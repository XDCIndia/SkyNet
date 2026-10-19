/**
 * Issue #681/#886 — Metric retention lifecycle: 1h downsampling rollups + S3 cold tier
 * + stall detection.
 *
 * Three tiers, one lifecycle:
 *
 *   hot   skynet.node_metrics          raw 1-minute samples, kept for
 *                                      METRICS_RAW_HOT_RETENTION_DAYS (default 90d,
 *                                      deleted by migration 018's cleanup_old_metrics —
 *                                      now guarded on the rollup existing, see
 *                                      scripts/data-retention.sh)
 *   warm  skynet.node_metrics_hourly   1-hour rollups produced by
 *                                      skynet.rollup_node_metrics_1h() (migration 198)
 *                                      for raw data older than METRICS_ROLLUP_AFTER_HOURS
 *                                      (default 24h); kept hot for
 *                                      METRICS_ROLLUP_HOT_RETENTION_DAYS (default 90d)
 *   cold  S3-compatible object store   rollups past the warm window exported as
 *                                      one NDJSON object per UTC day, tracked in the
 *                                      skynet.cold_tier_exports manifest, then
 *                                      (optionally) deleted from the warm table
 *
 * The lifecycle runs on a schedule (MetricRetentionLifecycle background job and
 * POST /api/cron/metric-retention), and the read path
 * (GET /api/v1/nodes/[id]/metrics/history) transparently spans all three tiers
 * via splitRangeByTier() + the manifest, so multi-year trend queries keep
 * working after the raw data is gone.
 *
 * S3 access reuses the dependency-free SigV4 signer from lib/replication-sinks
 * (#697), so AWS S3 and S3-compatible stores (MinIO, …) both work via
 * METRICS_COLD_TIER_ENDPOINT.
 *
 * #886 findings (measured against production 2026-08-03): the rollup and raw
 * prune passes both run correctly (bounded by migration 227 / #881); the cold
 * export has *never run* — `cold_tier_exports` sat at 0 rows with the pass
 * silently no-op'ing on missing S3 config. That's now loud: see
 * `coldTierUnconfiguredReason`, the `reason` field on `ColdExportPassResult`,
 * and `MetricRetentionStatus.cold.exportCapability`/`pendingExportDays`. This
 * module also now assesses (and alerts on) a lifecycle stall every sweep —
 * see `assessRetentionStall` / `checkMetricRetentionStall` — because the
 * rollup's own prior failure mode (repeated statement timeouts) never
 * rethrew far enough to trip the generic job-failure alert in
 * lib/job-monitor.ts.
 *
 * Knobs (all optional):
 *   METRICS_ROLLUP_AFTER_HOURS            — raw→rollup age (default 24)
 *   METRICS_RAW_HOT_RETENTION_DAYS        — raw hot window (default 90, matches migration 018)
 *   METRICS_ROLLUP_HOT_RETENTION_DAYS     — warm window before cold export (default 90)
 *   METRICS_COLD_TIER_BUCKET / _REGION / _ENDPOINT / _PREFIX
 *   METRICS_COLD_TIER_ACCESS_KEY_ID / _SECRET_ACCESS_KEY — cold tier on when bucket+keys set
 *   METRICS_COLD_DELETE_AFTER_EXPORT      — drop exported rollups from warm tier (default true)
 *   METRICS_COLD_EXPORT_MAX_DAYS_PER_RUN  — export budget per sweep (default 7)
 *   METRICS_RETENTION_STALL_GRACE_HOURS   — extra hours past rollupAfterHours before the
 *                                           rollup lag counts as stalled (default 6)
 *   METRICS_RETENTION_STALL_RAW_GRACE_DAYS — extra days past rawHotRetentionDays before
 *                                           un-pruned raw rows count as stalled (default 3)
 */

import crypto from 'crypto';
import { logger } from '@/lib/logger';
import { putS3Object, signSigV4, buildS3ObjectTarget, type S3SinkConfig } from '@/lib/replication-sinks';
import { measuredValue, unmeasured, type Measured } from '@/lib/measured-contract';

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

/** Minimal query signature shared by lib/db query and tests. */
export type QueryFn = (
  text: string,
  params?: unknown[]
) => Promise<{ rows: any[]; rowCount?: number | null }>;

// =============================================================================
// Configuration
// =============================================================================

export interface ColdTierConfig {
  enabled: boolean;
  bucket: string;
  region: string;
  endpoint?: string;
  /** Key prefix inside the bucket, normalized to end with '/'. */
  prefix: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export interface MetricRetentionConfig {
  /** Raw samples older than this are aggregated into 1h rollups. */
  rollupAfterHours: number;
  /** Raw hot window; informational here — deletion is owned by migration 018. */
  rawHotRetentionDays: number;
  /** Rollups older than this are exported to the cold tier. */
  rollupHotRetentionDays: number;
  coldTier: ColdTierConfig;
  /** Delete warm-tier rollups after a successful cold export + manifest write. */
  deleteAfterExport: boolean;
  /** Export budget per lifecycle sweep (UTC days). */
  maxExportDaysPerRun: number;
}

export const DEFAULT_RETENTION_CONFIG: Omit<MetricRetentionConfig, 'coldTier'> = {
  rollupAfterHours: 24,
  rawHotRetentionDays: 90,
  rollupHotRetentionDays: 90,
  deleteAfterExport: true,
  maxExportDaysPerRun: 7,
};

function envInt(env: Record<string, string | undefined>, key: string, fallback: number): number {
  const raw = parseInt(env[key] ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

function envBool(env: Record<string, string | undefined>, key: string, fallback: boolean): boolean {
  const raw = (env[key] ?? '').trim().toLowerCase();
  if (raw === '') return fallback;
  return raw === 'true' || raw === '1' || raw === 'yes';
}

export function retentionConfigFromEnv(env: Record<string, string | undefined> = process.env): MetricRetentionConfig {
  const bucket = (env.METRICS_COLD_TIER_BUCKET ?? '').trim();
  const accessKeyId = (env.METRICS_COLD_TIER_ACCESS_KEY_ID ?? '').trim();
  const secretAccessKey = (env.METRICS_COLD_TIER_SECRET_ACCESS_KEY ?? '').trim();
  const rawPrefix = (env.METRICS_COLD_TIER_PREFIX ?? 'metrics-cold/').trim().replace(/^\/+/, '');
  const endpoint = (env.METRICS_COLD_TIER_ENDPOINT ?? '').trim();
  return {
    rollupAfterHours: envInt(env, 'METRICS_ROLLUP_AFTER_HOURS', DEFAULT_RETENTION_CONFIG.rollupAfterHours),
    rawHotRetentionDays: envInt(env, 'METRICS_RAW_HOT_RETENTION_DAYS', DEFAULT_RETENTION_CONFIG.rawHotRetentionDays),
    rollupHotRetentionDays: envInt(env, 'METRICS_ROLLUP_HOT_RETENTION_DAYS', DEFAULT_RETENTION_CONFIG.rollupHotRetentionDays),
    coldTier: {
      enabled: bucket !== '' && accessKeyId !== '' && secretAccessKey !== '',
      bucket,
      region: (env.METRICS_COLD_TIER_REGION ?? 'us-east-1').trim() || 'us-east-1',
      ...(endpoint !== '' && { endpoint }),
      prefix: rawPrefix === '' ? '' : rawPrefix.endsWith('/') ? rawPrefix : `${rawPrefix}/`,
      accessKeyId,
      secretAccessKey,
    },
    deleteAfterExport: envBool(env, 'METRICS_COLD_DELETE_AFTER_EXPORT', DEFAULT_RETENTION_CONFIG.deleteAfterExport),
    maxExportDaysPerRun: envInt(env, 'METRICS_COLD_EXPORT_MAX_DAYS_PER_RUN', DEFAULT_RETENTION_CONFIG.maxExportDaysPerRun),
  };
}

/** Cold-tier connection as the shared S3 sink shape (for putS3Object/signSigV4). */
export function coldTierSinkConfig(cold: ColdTierConfig): S3SinkConfig {
  return {
    bucket: cold.bucket,
    region: cold.region,
    ...(cold.endpoint !== undefined && { endpoint: cold.endpoint }),
    prefix: cold.prefix,
    accessKeyId: cold.accessKeyId,
    secretAccessKey: cold.secretAccessKey,
  };
}

/**
 * #886: `cold_tier_exports` sat at 0 rows in production and nothing ever said
 * why — `runColdExportPass` just returned early on `!cfg.coldTier.enabled`.
 * Names exactly which env var(s) are unset, mirroring the
 * lib/measured-contract.ts convention that an unmeasured/disabled state must
 * carry a reason naming the actual cause rather than a bare boolean.
 * Returns null when the cold tier is actually enabled.
 */
export function coldTierUnconfiguredReason(cold: ColdTierConfig): string | null {
  if (cold.enabled) return null;
  const missing: string[] = [];
  if (cold.bucket === '') missing.push('METRICS_COLD_TIER_BUCKET');
  if (cold.accessKeyId === '') missing.push('METRICS_COLD_TIER_ACCESS_KEY_ID');
  if (cold.secretAccessKey === '') missing.push('METRICS_COLD_TIER_SECRET_ACCESS_KEY');
  return missing.length > 0
    ? `cold-tier export disabled: ${missing.join(', ')} not set`
    : 'cold-tier export disabled';
}

// =============================================================================
// Tier boundaries + range splitting (pure)
// =============================================================================

export interface RetentionBoundaries {
  /** Samples newer than this stay raw; older ones get rolled up. */
  rollupBoundaryMs: number;
  /** Raw samples older than this are out of the hot window (deleted by migration 018). */
  rawHotBoundaryMs: number;
  /** Rollups older than this belong to the cold tier. */
  rollupHotBoundaryMs: number;
}

export function retentionBoundaries(cfg: MetricRetentionConfig, nowMs: number): RetentionBoundaries {
  return {
    rollupBoundaryMs: nowMs - cfg.rollupAfterHours * HOUR_MS,
    rawHotBoundaryMs: nowMs - cfg.rawHotRetentionDays * DAY_MS,
    rollupHotBoundaryMs: nowMs - cfg.rollupHotRetentionDays * DAY_MS,
  };
}

export type MetricTier = 'raw' | 'rollup' | 'cold';

export interface TierSegment {
  tier: MetricTier;
  fromMs: number;
  toMs: number;
}

/**
 * Split a query range [fromMs, toMs) into the tiers that hold the data.
 * Segments are returned oldest-first and never overlap. `cold` segments are
 * classified regardless of whether the cold tier is configured — the caller
 * decides whether to fetch them.
 */
export function splitRangeByTier(
  fromMs: number,
  toMs: number,
  cfg: MetricRetentionConfig,
  nowMs: number
): TierSegment[] {
  const b = retentionBoundaries(cfg, nowMs);
  const segments: TierSegment[] = [];
  const push = (tier: MetricTier, lo: number, hi: number) => {
    const from = Math.max(lo, fromMs);
    const to = Math.min(hi, toMs);
    if (from < to) segments.push({ tier, fromMs: from, toMs: to });
  };
  push('cold', -Infinity, b.rollupHotBoundaryMs);
  push('rollup', b.rollupHotBoundaryMs, b.rollupBoundaryMs);
  push('raw', b.rollupBoundaryMs, Infinity);
  return segments;
}

// =============================================================================
// Cold-tier object keys + NDJSON (pure)
// =============================================================================

export function dayFloorMs(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10); // yyyy-mm-dd
}

/**
 * Deterministic cold-tier key for one UTC day of rollups:
 * <prefix>node_metrics_hourly/yyyy/mm/dd/node_metrics_hourly_<yyyy-mm-dd>.ndjson
 * Deterministic so reruns PUT the same object and the manifest's
 * UNIQUE(object_key) makes the export idempotent.
 */
export function buildColdObjectKey(prefix: string, dayStartMs: number): string {
  const day = isoDay(dayStartMs);
  return `${prefix}node_metrics_hourly/${day.slice(0, 4)}/${day.slice(5, 7)}/${day.slice(8, 10)}/node_metrics_hourly_${day}.ndjson`;
}

export function sha256Hex(data: string | Buffer): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/** Serialize rollup rows as newline-delimited JSON (one object per line). */
export function serializeRollupsToNdjson(rows: Record<string, unknown>[]): string {
  if (rows.length === 0) return '';
  return rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

/** Parse a cold-tier NDJSON object back into rollup rows. Throws on malformed input. */
export function parseRollupsNdjson(text: string): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const parsed = JSON.parse(trimmed);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('cold-tier object contains a non-object line');
    }
    rows.push(parsed as Record<string, unknown>);
  }
  return rows;
}

// =============================================================================
// History point mapping + merge (pure)
// =============================================================================

/** Public point shape shared by the metrics-history API across all tiers. */
export interface MetricHistoryPoint {
  timestamp: string; // ISO
  block_height: number;
  peer_count: number;
  cpu_percent: number;
  memory_percent: number;
  disk_percent: number;
  sync_percent: number;
  rpc_latency_ms: number;
  chain_data_size: number;
  database_size: number;
  disk_read_bps: number;
  disk_write_bps: number;
  disk_iops: number;
  net_rx_bps: number;
  net_tx_bps: number;
}

function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** Map a node_metrics_hourly row (DB or cold-tier NDJSON) to the public point shape. */
export function rollupRowToHistoryPoint(row: Record<string, unknown>): MetricHistoryPoint {
  const bucket = row.bucket;
  return {
    timestamp:
      bucket instanceof Date
        ? bucket.toISOString()
        : new Date(String(bucket)).toISOString(),
    block_height: Math.round(num(row.avg_block_height)),
    peer_count: Math.round(num(row.avg_peer_count)),
    cpu_percent: num(row.avg_cpu_percent),
    memory_percent: num(row.avg_memory_percent),
    disk_percent: num(row.avg_disk_percent),
    sync_percent: num(row.avg_sync_percent),
    rpc_latency_ms: num(row.avg_rpc_latency_ms),
    chain_data_size: Math.round(num(row.avg_chain_data_size)),
    database_size: Math.round(num(row.avg_database_size)),
    disk_read_bps: num(row.avg_disk_read_bps),
    disk_write_bps: num(row.avg_disk_write_bps),
    disk_iops: num(row.avg_disk_iops),
    net_rx_bps: num(row.avg_net_rx_bps),
    net_tx_bps: num(row.avg_net_tx_bps),
  };
}

/**
 * Merge tier point lists into one ascending series. On timestamp collisions
 * the hotter tier wins (first argument has priority), so a freshly rolled-up
 * hour never duplicates the raw samples still covering it.
 */
export function mergeMetricSeries(
  ...series: MetricHistoryPoint[][]
): MetricHistoryPoint[] {
  const byTs = new Map<number, MetricHistoryPoint>();
  // Later arguments are colder — only fill timestamps the hotter tiers missed.
  for (const points of [...series].reverse()) {
    for (const p of points) {
      byTs.set(new Date(p.timestamp).getTime(), p);
    }
  }
  return [...byTs.values()].sort(
    (a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime()
  );
}

// =============================================================================
// Rollup pass (hot → warm)
// =============================================================================

export interface RollupPassResult {
  bucketsUpserted: number;
  ranAt: string;
}

/** Run the rollup policy once: aggregate raw samples older than the configured window. */
export async function runRollupPass(q: QueryFn, cfg: MetricRetentionConfig): Promise<RollupPassResult> {
  const res = await q(
    `SELECT skynet.rollup_node_metrics_1h(make_interval(hours => $1)) AS buckets`,
    [cfg.rollupAfterHours]
  );
  return {
    bucketsUpserted: Number(res.rows[0]?.buckets ?? 0),
    ranAt: new Date().toISOString(),
  };
}

// =============================================================================
// Cold-tier export pass (warm → cold)
// =============================================================================

export interface ColdExportDayResult {
  day: string; // yyyy-mm-dd
  objectKey: string;
  rows: number;
  bytes: number;
  sha256: string;
  deletedFromWarm: boolean;
}

export interface ColdExportPassResult {
  enabled: boolean;
  exported: ColdExportDayResult[];
  pendingDays: number;
  error?: string;
  /** Populated (only) when `enabled` is false — names the actual missing config, per #886. */
  reason?: string;
}

export interface ColdExportOptions {
  /** Injectable object PUT (tests). Defaults to SigV4 PUT against the configured tier. */
  putObject?: (key: string, body: string) => Promise<void>;
  nowMs?: number;
}

/**
 * UTC days with `node_metrics_hourly` rollups past the warm window that have
 * not yet been recorded in the `cold_tier_exports` manifest, oldest first.
 * Shared by `runColdExportPass` (which then PUTs and deletes) and
 * `getMetricRetentionStatus`/`assessCurrentRetentionStall` (read-only, so the
 * warm-tier backlog stays visible even when the cold tier is disabled — #886).
 */
async function queryPendingColdExportDays(
  q: QueryFn,
  cfg: MetricRetentionConfig,
  nowMs: number
): Promise<number[]> {
  const warmBoundary = new Date(retentionBoundaries(cfg, nowMs).rollupHotBoundaryMs);
  // Candidate UTC days with rollups older than the warm window.
  const daysRes = await q(
    `SELECT DISTINCT date_trunc('day', bucket) AS day
       FROM skynet.node_metrics_hourly
      WHERE bucket < $1
      ORDER BY day ASC
      LIMIT 400`,
    [warmBoundary]
  );
  const days: number[] = daysRes.rows
    .map((r) => new Date(r.day).getTime())
    .filter((ms) => Number.isFinite(ms));
  if (days.length === 0) return [];

  // Skip days already exported (manifest dedupe).
  const keys = days.map((d) => buildColdObjectKey(cfg.coldTier.prefix, d));
  const exportedRes = await q(
    `SELECT object_key FROM skynet.cold_tier_exports WHERE object_key = ANY($1)`,
    [keys]
  );
  const alreadyExported = new Set(exportedRes.rows.map((r) => r.object_key as string));
  return days.filter((d, i) => !alreadyExported.has(keys[i]!));
}

/**
 * Export warm-tier rollups past the warm window to the cold tier, one NDJSON
 * object per UTC day. Per day: PUT object → write manifest row → (optionally)
 * delete the warm rows. A failure at any step stops before the delete, so a
 * rerun re-exports the same deterministic key idempotently.
 *
 * #886: when the cold tier is unconfigured this used to return silently —
 * `cold_tier_exports` sat at 0 rows in production with nothing in the logs to
 * explain why. It now logs a loud warning naming the exact missing env
 * var(s) every sweep instead of no-op'ing quietly.
 */
export async function runColdExportPass(
  q: QueryFn,
  cfg: MetricRetentionConfig,
  options: ColdExportOptions = {}
): Promise<ColdExportPassResult> {
  if (!cfg.coldTier.enabled) {
    const reason = coldTierUnconfiguredReason(cfg.coldTier) ?? 'cold-tier export disabled';
    logger.warn(
      '[MetricRetention] cold-tier export is unconfigured; warm-tier rollups will accumulate unbounded until this is set',
      { reason }
    );
    return { enabled: false, exported: [], pendingDays: 0, reason };
  }

  const result: ColdExportPassResult = { enabled: true, exported: [], pendingDays: 0 };
  const nowMs = options.nowMs ?? Date.now();
  const sink = coldTierSinkConfig(cfg.coldTier);
  const putObject =
    options.putObject ??
    ((key: string, body: string) => putS3Object(sink, key, body, 'application/x-ndjson'));

  try {
    const pending = await queryPendingColdExportDays(q, cfg, nowMs);
    result.pendingDays = pending.length;
    if (pending.length === 0) return result;

    for (const dayMs of pending.slice(0, cfg.maxExportDaysPerRun)) {
      const key = buildColdObjectKey(cfg.coldTier.prefix, dayMs);
      const dayStart = new Date(dayMs);
      const dayEnd = new Date(dayMs + DAY_MS);
      const rowsRes = await q(
        `SELECT * FROM skynet.node_metrics_hourly
          WHERE bucket >= $1 AND bucket < $2
          ORDER BY node_id, bucket`,
        [dayStart, dayEnd]
      );
      const rows = rowsRes.rows.map((r) => ({
        ...r,
        bucket: r.bucket instanceof Date ? r.bucket.toISOString() : r.bucket,
      }));
      if (rows.length === 0) continue; // manifest hole — nothing to export
      const body = serializeRollupsToNdjson(rows);
      const digest = sha256Hex(body);

      await putObject(key, body);

      await q(
        `INSERT INTO skynet.cold_tier_exports
           (tier, bucket_name, object_key, range_start, range_end, row_count, byte_size, sha256)
         VALUES ('s3', $1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (object_key) DO NOTHING`,
        [cfg.coldTier.bucket, key, dayStart, dayEnd, rows.length, Buffer.byteLength(body), digest]
      );

      let deletedFromWarm = false;
      if (cfg.deleteAfterExport) {
        await q(
          `DELETE FROM skynet.node_metrics_hourly WHERE bucket >= $1 AND bucket < $2`,
          [dayStart, dayEnd]
        );
        deletedFromWarm = true;
      }

      result.exported.push({
        day: isoDay(dayMs),
        objectKey: key,
        rows: rows.length,
        bytes: Buffer.byteLength(body),
        sha256: digest,
        deletedFromWarm,
      });
    }
  } catch (err) {
    result.error = err instanceof Error ? err.message : String(err);
    logger.error('[MetricRetention] cold-tier export pass failed', { message: result.error });
  }
  return result;
}

// =============================================================================
// Lifecycle orchestration
// =============================================================================

export interface RawPrunePassResult {
  /** Rows deleted this sweep (0 when nothing was past the boundary). */
  deleted: number;
  /** Batches issued; hitting the cap means more remains for the next sweep. */
  batches: number;
  /** True when the batch cap stopped the sweep early rather than exhaustion. */
  capped: boolean;
  boundary: string;
}

export interface MetricRetentionRunResult {
  rollup: RollupPassResult | { skipped: true; error: string };
  rawPrune: RawPrunePassResult | { skipped: true; error: string };
  coldExport: ColdExportPassResult;
  /** #886: bounds node_metrics_hourly growth whether or not the cold tier is configured. */
  warmPrune: WarmPrunePassResult | { skipped: true; error: string };
  stall: RetentionStallCheckResult;
  ranAt: string;
}

/** Max DELETE batches per sweep; bounds one sweep's work, not total progress. */
const RAW_PRUNE_MAX_BATCHES = 20;
/** Rows per DELETE. Small enough to stay well inside DB_STATEMENT_TIMEOUT (30s). */
const RAW_PRUNE_BATCH_ROWS = 50_000;

/**
 * Delete raw samples past `rawHotRetentionDays`, in bounded batches.
 *
 * #881: `rawHotBoundaryMs` was computed and then never used — no code path
 * anywhere deleted from `skynet.node_metrics`. The only raw DELETE in the repo
 * lives in `app/api/v1/maintenance/cleanup/route.ts`, which nothing schedules,
 * so `METRICS_RAW_HOT_RETENTION_DAYS` was dead config. The table therefore grew
 * monotonically — 34.4M rows at ~4.46M/day when this was written — regardless
 * of how retention was configured. That growth is what pushed the rollup and
 * two API endpoints past the statement timeout.
 *
 * Two safety properties:
 *
 *  1. **Never delete a raw row whose hourly aggregate does not exist.** The
 *     boundary is clamped so pruning cannot outrun the rollup: if the rollup is
 *     stalled or behind, the clamp holds raw data until it catches up. Losing
 *     raw detail that was never aggregated would be irreversible.
 *  2. **Bounded batches.** A single unqualified DELETE over millions of rows
 *     would exceed the statement timeout and roll back, achieving nothing while
 *     holding locks. Batching makes partial progress durable, and the cap keeps
 *     one sweep short so the hourly cadence stays predictable.
 */
export async function runRawPrunePass(
  q: QueryFn,
  cfg: MetricRetentionConfig
): Promise<RawPrunePassResult> {
  const boundaryMs = Date.now() - cfg.rawHotRetentionDays * DAY_MS;
  const boundary = new Date(boundaryMs).toISOString();

  // Clamp to the newest fully-rolled-up bucket: never prune ahead of the rollup.
  const guard = await q(
    `SELECT MAX(bucket) AS max_bucket FROM skynet.node_metrics_hourly`
  );
  const maxBucket = guard.rows[0]?.max_bucket as Date | string | null | undefined;
  if (maxBucket == null) {
    // Nothing aggregated yet — pruning now would discard un-aggregated detail.
    return { deleted: 0, batches: 0, capped: false, boundary };
  }
  const rollupFrontierMs = new Date(maxBucket as string).getTime();
  const effectiveMs = Math.min(boundaryMs, rollupFrontierMs);
  const effective = new Date(effectiveMs).toISOString();

  let deleted = 0;
  let batches = 0;
  for (; batches < RAW_PRUNE_MAX_BATCHES; batches += 1) {
    const res = await q(
      `DELETE FROM skynet.node_metrics
         WHERE ctid IN (
           SELECT ctid FROM skynet.node_metrics
             WHERE collected_at < $1
             LIMIT $2
         )`,
      [effective, RAW_PRUNE_BATCH_ROWS]
    );
    const n = res.rowCount ?? 0;
    deleted += n;
    if (n < RAW_PRUNE_BATCH_ROWS) {
      return { deleted, batches: batches + 1, capped: false, boundary: effective };
    }
  }
  return { deleted, batches, capped: true, boundary: effective };
}

// =============================================================================
// Warm prune pass (bounds node_metrics_hourly growth without requiring S3) (#886)
//
// #1039 made the cold-export silence honest (a named `reason` instead of a
// bare no-op), but it did not make warm-tier growth *bounded*: cold export is
// what permits `node_metrics_hourly` rows to be pruned, so as long as the
// cold tier is unconfigured, rollups accumulate forever. An S3 integration
// needs owner-provided bucket + credentials and is explicitly out of scope
// here — this pass makes warm-tier growth bounded either way:
//
//  - cold tier configured: this is a *safety net*, not the primary deletion
//    path. `runColdExportPass` already deletes each day's rows immediately
//    after a successful export+manifest write (when `deleteAfterExport` is
//    true) — that is the normal path and this pass does not duplicate it. It
//    only cleans up rows for days that are **already recorded** in
//    `cold_tier_exports` (a prior sweep exported them) but are still present
//    in the warm table, e.g. because `deleteAfterExport` was `false` at
//    export time and later flipped to `true`, or a crash landed between the
//    manifest INSERT and the DELETE in a previous run. It never deletes a day
//    that has not been recorded in the manifest — an un-exported day is
//    always left for `runColdExportPass` to decide, never force-pruned here.
//  - cold tier unconfigured: the data past the warm window is never going to
//    be archived, so keeping it forever is not "safe", it is just growth
//    with a status flag nobody is watching. This branch deletes it — but
//    loudly: every sweep logs a warning naming the exact reason
//    (`coldTierUnconfiguredReason`) and the boundary used, so an operator can
//    see rollups are being discarded rather than silently kept or silently
//    dropped.
//
// Both branches reuse the existing `rollupHotRetentionDays` config surface
// (default 90d) rather than adding a new knob — the same number that already
// gates cold-export eligibility now also gates warm deletion when there is no
// cold tier to defer to. And both branches reuse `runRawPrunePass`'s shape:
// ctid-batched DELETEs capped per sweep, never an unbounded DELETE.
// =============================================================================

export interface WarmPrunePassResult {
  /** Rows deleted this sweep (0 when nothing was past the boundary, or pruning was skipped). */
  deleted: number;
  /** Batches issued; hitting the cap means more remains for the next sweep. */
  batches: number;
  /** True when the batch cap stopped the sweep early rather than exhaustion. */
  capped: boolean;
  /** The boundary actually used, after the recent-data clamp. */
  boundary: string;
  /**
   * - `archived-safety-net`: cold tier configured; only rows already recorded
   *   in `cold_tier_exports` were considered.
   * - `unarchived-explicit`: cold tier unconfigured; rows past the warm
   *   window were deleted without ever being archived. Always logged.
   * - `skipped`: cold tier configured with `deleteAfterExport: false` — warm
   *   copies are being kept intentionally, so nothing was pruned here either.
   */
  mode: 'archived-safety-net' | 'unarchived-explicit' | 'skipped';
  /** UTC days considered past the warm boundary (before filtering to already-exported ones). */
  daysConsidered: number;
  /** Present on `unarchived-explicit` (why this is allowed to delete un-archived data) and `skipped`. */
  reason?: string;
}

/** Max DELETE batches per sweep; mirrors RAW_PRUNE_MAX_BATCHES's role for the warm tier. */
const WARM_PRUNE_MAX_BATCHES = 20;
/** Rows per DELETE. Same budget as raw pruning — stays well inside DB_STATEMENT_TIMEOUT (30s). */
const WARM_PRUNE_BATCH_ROWS = 50_000;
/** UTC days considered per sweep in the archived-safety-net branch; mirrors maxExportDaysPerRun. */
const WARM_PRUNE_MAX_DAYS_PER_RUN = 7;

/**
 * The warm-prune boundary, clamped so a misconfigured (too-short)
 * `rollupHotRetentionDays` can never reach into data more recent than one
 * full rollup cycle (`rollupAfterHours`). Buckets younger than that may still
 * be receiving incremental rollup upserts (migration 198's
 * `ON CONFLICT ... DO UPDATE` keyed on `last_sample_at > h.rolled_up_at`), so
 * they are never eligible for deletion regardless of how aggressively
 * `rollupHotRetentionDays` is configured.
 */
function warmPruneBoundaryMs(cfg: MetricRetentionConfig, nowMs: number): number {
  const configuredBoundaryMs = retentionBoundaries(cfg, nowMs).rollupHotBoundaryMs;
  const rollupSafetyBoundaryMs = nowMs - cfg.rollupAfterHours * HOUR_MS;
  return Math.min(configuredBoundaryMs, rollupSafetyBoundaryMs);
}

/**
 * Batched, capped DELETE of `node_metrics_hourly` rows in [dayStartMs, dayEndMs).
 * Shares `runRawPrunePass`'s ctid-batched shape so a single call cannot run away.
 */
async function deleteWarmRowsBatched(
  q: QueryFn,
  fromMs: number,
  toMs: number | null,
  maxBatches: number,
  batchRows: number
): Promise<{ deleted: number; batches: number; capped: boolean }> {
  let deleted = 0;
  let batches = 0;
  const whereClause =
    toMs == null
      ? `WHERE bucket < $1 LIMIT $2`
      : `WHERE bucket >= $1 AND bucket < $2 LIMIT $3`;
  const params = toMs == null ? [new Date(fromMs), batchRows] : [new Date(fromMs), new Date(toMs), batchRows];
  for (; batches < maxBatches; batches += 1) {
    const res = await q(
      `DELETE FROM skynet.node_metrics_hourly
         WHERE ctid IN (
           SELECT ctid FROM skynet.node_metrics_hourly
             ${whereClause}
         )`,
      params
    );
    const n = res.rowCount ?? 0;
    deleted += n;
    if (n < batchRows) return { deleted, batches: batches + 1, capped: false };
  }
  return { deleted, batches, capped: true };
}

/**
 * Bound `node_metrics_hourly` growth regardless of whether the cold tier is
 * configured. See the module section header above for the full rationale;
 * in short: cold-configured only cleans up rows the manifest already says
 * were archived (a safety net — the normal deletion happens inline in
 * `runColdExportPass`), cold-unconfigured explicitly (and loudly) prunes past
 * the warm window since that data will never be archived.
 */
export async function runWarmPrunePass(
  q: QueryFn,
  cfg: MetricRetentionConfig,
  nowMs: number = Date.now()
): Promise<WarmPrunePassResult> {
  const boundaryMs = warmPruneBoundaryMs(cfg, nowMs);
  const boundary = new Date(boundaryMs).toISOString();

  if (cfg.coldTier.enabled) {
    if (!cfg.deleteAfterExport) {
      return {
        deleted: 0,
        batches: 0,
        capped: false,
        boundary,
        mode: 'skipped',
        daysConsidered: 0,
        reason: 'cold tier configured with deleteAfterExport=false; warm rollups are being retained intentionally',
      };
    }

    // Safety net only: find days past the boundary that are ALREADY recorded
    // in the cold_tier_exports manifest but still linger in the warm table.
    // Days not yet in the manifest are left entirely to runColdExportPass —
    // never force-deleted here, so an un-exported day is never lost.
    const daysRes = await q(
      `SELECT DISTINCT date_trunc('day', bucket) AS day
         FROM skynet.node_metrics_hourly
        WHERE bucket < $1
        ORDER BY day ASC
        LIMIT 400`,
      [new Date(boundaryMs)]
    );
    const days: number[] = daysRes.rows
      .map((r) => new Date(r.day).getTime())
      .filter((ms) => Number.isFinite(ms));
    if (days.length === 0) {
      return { deleted: 0, batches: 0, capped: false, boundary, mode: 'archived-safety-net', daysConsidered: 0 };
    }

    const keys = days.map((d) => buildColdObjectKey(cfg.coldTier.prefix, d));
    const exportedRes = await q(
      `SELECT object_key FROM skynet.cold_tier_exports WHERE object_key = ANY($1)`,
      [keys]
    );
    const alreadyExported = new Set(exportedRes.rows.map((r) => r.object_key as string));
    const archivedDays = days.filter((_, i) => alreadyExported.has(keys[i]!));

    if (archivedDays.length === 0) {
      return { deleted: 0, batches: 0, capped: false, boundary, mode: 'archived-safety-net', daysConsidered: days.length };
    }

    logger.info(
      '[MetricRetention] warm-tier safety-net prune: rows already archived to the cold tier are still present in node_metrics_hourly; cleaning up',
      { archivedDays: archivedDays.length, daysConsidered: days.length, boundary }
    );

    let deleted = 0;
    let batches = 0;
    let capped = false;
    for (const dayMs of archivedDays.slice(0, WARM_PRUNE_MAX_DAYS_PER_RUN)) {
      const remainingBatches = WARM_PRUNE_MAX_BATCHES - batches;
      if (remainingBatches <= 0) {
        capped = true;
        break;
      }
      const dayResult = await deleteWarmRowsBatched(
        q,
        dayMs,
        dayMs + DAY_MS,
        remainingBatches,
        WARM_PRUNE_BATCH_ROWS
      );
      deleted += dayResult.deleted;
      batches += dayResult.batches;
      if (dayResult.capped) {
        capped = true;
        break;
      }
    }

    return { deleted, batches, capped, boundary, mode: 'archived-safety-net', daysConsidered: days.length };
  }

  // Cold tier unconfigured: pruning past the warm window is the honest
  // behaviour (this data is not being archived and never will be), but it
  // must be explicit and logged — never silent.
  const reason = coldTierUnconfiguredReason(cfg.coldTier) ?? 'cold-tier export disabled';
  logger.warn(
    '[MetricRetention] cold-tier export is unconfigured; pruning node_metrics_hourly rows past the warm retention ' +
      'window without archiving them — this permanently discards aggregated history older than rollupHotRetentionDays',
    { reason, boundary, rollupHotRetentionDays: cfg.rollupHotRetentionDays }
  );

  const { deleted, batches, capped } = await deleteWarmRowsBatched(
    q,
    boundaryMs,
    null,
    WARM_PRUNE_MAX_BATCHES,
    WARM_PRUNE_BATCH_ROWS
  );
  if (deleted > 0) {
    logger.warn('[MetricRetention] pruned un-archived warm-tier rollups past the retention window', {
      deleted,
      batches,
      capped,
      boundary,
    });
  }
  return { deleted, batches, capped, boundary, mode: 'unarchived-explicit', daysConsidered: 0, reason };
}

// =============================================================================
// Stall detection + alert (#886)
//
// The rollup's ~4-day death spiral (each hourly run re-aggregated all
// history, timed out at DB_STATEMENT_TIMEOUT, and grew the backlog for the
// next run) never surfaced as a job failure: runRollupPass's exception is
// caught right here in runMetricRetentionLifecycle and downgraded to
// `{ skipped: true }` — it never rethrows to services/background-jobs.ts's
// scheduleJob(), so lib/job-monitor.ts's generic "N consecutive failures"
// alert never fired; the scheduler kept reporting the job as started and
// successful every hour. "Did the job start" is therefore not a sufficient
// signal for this specific failure mode.
//
// What actually would have caught it is the data: node_metrics_hourly's
// newest bucket falling further behind NOW() than the rollup's own configured
// window allows, and/or raw skynet.node_metrics rows surviving well past the
// prune boundary (runRawPrunePass's clamp deliberately holds raw data back
// when the rollup is behind, so a stalled rollup shows up here too). Both are
// assessed directly from the tables the lifecycle is supposed to be
// advancing, independent of whether the job runner thinks it succeeded.
// =============================================================================

export interface RetentionStallConfig {
  /** Extra hours of tolerance past cfg.rollupAfterHours before rollup lag counts as stalled. */
  rollupStallGraceHours: number;
  /** Extra days of tolerance past cfg.rawHotRetentionDays before un-pruned raw rows count as stalled. */
  rawPruneStallGraceDays: number;
}

export const DEFAULT_STALL_CONFIG: RetentionStallConfig = {
  rollupStallGraceHours: 6,
  rawPruneStallGraceDays: 3,
};

export function retentionStallConfigFromEnv(
  env: Record<string, string | undefined> = process.env
): RetentionStallConfig {
  return {
    rollupStallGraceHours: envInt(
      env,
      'METRICS_RETENTION_STALL_GRACE_HOURS',
      DEFAULT_STALL_CONFIG.rollupStallGraceHours
    ),
    rawPruneStallGraceDays: envInt(
      env,
      'METRICS_RETENTION_STALL_RAW_GRACE_DAYS',
      DEFAULT_STALL_CONFIG.rawPruneStallGraceDays
    ),
  };
}

/** One sweep's DELETE budget (RAW_PRUNE_MAX_BATCHES * RAW_PRUNE_BATCH_ROWS) — anything past this is "a lot", not an exact count. */
const RAW_STALL_COUNT_CAP = RAW_PRUNE_MAX_BATCHES * RAW_PRUNE_BATCH_ROWS;

export interface RetentionStallInputs {
  /** MAX(bucket) from node_metrics_hourly, epoch ms; null when the warm tier has no rows at all. */
  newestRollupBucketMs: number | null;
  /** True when raw rows older than cfg.rollupAfterHours exist — i.e. the rollup has real work waiting. */
  hasRollupableRawBacklog: boolean;
  /** Raw rows older than (rawHotRetentionDays + rawPruneStallGraceDays), capped at RAW_STALL_COUNT_CAP. */
  rawRowsPastGraceBoundary: number;
  nowMs: number;
}

export interface RetentionStallAssessment {
  stalled: boolean;
  /** Human-readable reasons, empty when healthy. */
  reasons: string[];
  rollupLagHours: number | null;
  rollupLagAllowedHours: number;
  rawRowsPastGraceBoundary: number;
  /** True when rawRowsPastGraceBoundary hit RAW_STALL_COUNT_CAP (the real count is >= this). */
  rawRowsPastGraceBoundaryCapped: boolean;
}

/**
 * Pure stall assessment — no I/O, fully unit-testable. See the module header
 * above for why this checks the data rather than "did the job run".
 */
export function assessRetentionStall(
  inputs: RetentionStallInputs,
  cfg: Pick<MetricRetentionConfig, 'rollupAfterHours' | 'rawHotRetentionDays'>,
  stallCfg: RetentionStallConfig = DEFAULT_STALL_CONFIG
): RetentionStallAssessment {
  const rollupLagAllowedHours = cfg.rollupAfterHours + stallCfg.rollupStallGraceHours;
  const reasons: string[] = [];

  let rollupLagHours: number | null = null;
  if (inputs.newestRollupBucketMs == null) {
    if (inputs.hasRollupableRawBacklog) {
      reasons.push(
        'node_metrics_hourly has no rows at all even though raw rows old enough to roll up exist'
      );
    }
    // else: system is simply younger than rollupAfterHours — nothing to roll up yet, not a stall.
  } else {
    rollupLagHours = (inputs.nowMs - inputs.newestRollupBucketMs) / HOUR_MS;
    if (rollupLagHours > rollupLagAllowedHours) {
      reasons.push(
        `node_metrics_hourly's newest bucket is ${rollupLagHours.toFixed(1)}h behind now, ` +
          `exceeding the ${rollupLagAllowedHours}h allowed (rollupAfterHours=${cfg.rollupAfterHours} ` +
          `+ ${stallCfg.rollupStallGraceHours}h grace)`
      );
    }
  }

  const rawRowsPastGraceBoundaryCapped = inputs.rawRowsPastGraceBoundary >= RAW_STALL_COUNT_CAP;
  if (inputs.rawRowsPastGraceBoundary > 0) {
    const boundaryDays = cfg.rawHotRetentionDays + stallCfg.rawPruneStallGraceDays;
    reasons.push(
      `${inputs.rawRowsPastGraceBoundary}${rawRowsPastGraceBoundaryCapped ? '+' : ''} raw node_metrics ` +
        `rows are older than the ${boundaryDays}-day prune+grace boundary (rawHotRetentionDays=` +
        `${cfg.rawHotRetentionDays} + ${stallCfg.rawPruneStallGraceDays}d grace)`
    );
  }

  return {
    stalled: reasons.length > 0,
    reasons,
    rollupLagHours,
    rollupLagAllowedHours,
    rawRowsPastGraceBoundary: inputs.rawRowsPastGraceBoundary,
    rawRowsPastGraceBoundaryCapped,
  };
}

export interface RetentionStallStatus extends RetentionStallAssessment {
  /** False when node_metrics_hourly is unreachable (migration 198 not applied) — stall cannot be assessed. */
  measured: boolean;
  unmeasuredReason?: string;
}

function unmeasuredStallStatus(
  cfg: Pick<MetricRetentionConfig, 'rollupAfterHours' | 'rawHotRetentionDays'>,
  stallCfg: RetentionStallConfig,
  reason: string
): RetentionStallStatus {
  return {
    stalled: false,
    reasons: [],
    rollupLagHours: null,
    rollupLagAllowedHours: cfg.rollupAfterHours + stallCfg.rollupStallGraceHours,
    rawRowsPastGraceBoundary: 0,
    rawRowsPastGraceBoundaryCapped: false,
    measured: false,
    unmeasuredReason: reason,
  };
}

/**
 * Read-only stall assessment against live tables — no alert side effects, so
 * this is safe to call from a GET status endpoint. `checkMetricRetentionStall`
 * below wraps this with the alert raise/resolve.
 */
export async function assessCurrentRetentionStall(
  q: QueryFn,
  cfg: MetricRetentionConfig,
  stallCfg: RetentionStallConfig = retentionStallConfigFromEnv(),
  nowMs: number = Date.now()
): Promise<RetentionStallStatus> {
  let newestRollupBucketMs: number | null;
  try {
    const res = await q(`SELECT MAX(bucket) AS newest FROM skynet.node_metrics_hourly`);
    const newest = res.rows[0]?.newest;
    newestRollupBucketMs = newest ? new Date(newest as string).getTime() : null;
  } catch (err) {
    // migration 198 not applied — nothing installed yet, not a stall.
    return unmeasuredStallStatus(
      cfg,
      stallCfg,
      `node_metrics_hourly unreachable: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const rollupBoundaryMs = nowMs - cfg.rollupAfterHours * HOUR_MS;
  let hasRollupableRawBacklog = false;
  try {
    const res = await q(
      `SELECT EXISTS (SELECT 1 FROM skynet.node_metrics WHERE collected_at < $1) AS has_backlog`,
      [new Date(rollupBoundaryMs)]
    );
    hasRollupableRawBacklog = Boolean(res.rows[0]?.has_backlog);
  } catch (err) {
    logger.warn('[MetricRetention] stall check: raw backlog probe failed', {
      message: err instanceof Error ? err.message : String(err),
    });
  }

  const rawGraceBoundaryMs = nowMs - (cfg.rawHotRetentionDays + stallCfg.rawPruneStallGraceDays) * DAY_MS;
  let rawRowsPastGraceBoundary = 0;
  try {
    const res = await q(
      `SELECT COUNT(*)::BIGINT AS n FROM (
         SELECT 1 FROM skynet.node_metrics WHERE collected_at < $1 LIMIT $2
       ) capped`,
      [new Date(rawGraceBoundaryMs), RAW_STALL_COUNT_CAP]
    );
    rawRowsPastGraceBoundary = Number(res.rows[0]?.n ?? 0);
  } catch (err) {
    logger.warn('[MetricRetention] stall check: raw grace-boundary count failed', {
      message: err instanceof Error ? err.message : String(err),
    });
  }

  const assessment = assessRetentionStall(
    { newestRollupBucketMs, hasRollupableRawBacklog, rawRowsPastGraceBoundary, nowMs },
    cfg,
    stallCfg
  );
  return { ...assessment, measured: true };
}

const RETENTION_STALL_FINGERPRINT = 'metric-retention-stall';

/**
 * Fire (or refresh) the deduped stall alert. Follows lib/job-monitor.ts's
 * `ON CONFLICT (fingerprint) WHERE status = 'active' AND fingerprint IS NOT
 * NULL` idiom — the only unique index on skynet.alerts.fingerprint is that
 * exact partial index (migration 038/113), so a bare `ON CONFLICT
 * (fingerprint)` 42P10s on every insert once one active row exists. DO
 * NOTHING (not DO UPDATE) so the still-stalled case doesn't re-notify
 * on-call every sweep.
 */
async function raiseRetentionStallAlert(q: QueryFn, assessment: RetentionStallAssessment): Promise<boolean> {
  const message =
    `Metric retention lifecycle appears stalled: ${assessment.reasons.join('; ')}. ` +
    `The rollup or raw-prune pass may be failing silently (e.g. timing out without throwing) while the ` +
    `job scheduler still reports success — check node_metrics_hourly freshness and node_metrics row age ` +
    `directly, not just job-run status (#886).`;

  const res = await q(
    `INSERT INTO skynet.alerts
       (severity, title, message, status, fingerprint, triggered_at, rule_type)
     VALUES ('critical', $1, $2, 'active', $3, NOW(), 'metric_retention_stall')
     ON CONFLICT (fingerprint) WHERE status = 'active' AND fingerprint IS NOT NULL
     DO NOTHING
     RETURNING id`,
    ['Metric retention lifecycle stalled', message, RETENTION_STALL_FINGERPRINT]
  ).catch((err) => {
    logger.error('[MetricRetention] failed to raise stall alert', {
      message: err instanceof Error ? err.message : String(err),
    });
    return { rows: [] as any[] };
  });
  return (res?.rows?.length ?? 0) > 0;
}

async function resolveRetentionStallAlert(q: QueryFn): Promise<boolean> {
  const res = await q(
    `UPDATE skynet.alerts
        SET status = 'resolved', resolved_at = NOW()
      WHERE fingerprint = $1 AND status = 'active'`,
    [RETENTION_STALL_FINGERPRINT]
  ).catch((err) => {
    logger.error('[MetricRetention] failed to resolve stall alert', {
      message: err instanceof Error ? err.message : String(err),
    });
    return { rows: [] as any[], rowCount: 0 };
  });
  return (res?.rowCount ?? 0) > 0;
}

export interface RetentionStallCheckResult extends RetentionStallStatus {
  alerted: boolean;
  resolved: boolean;
}

/**
 * Assess the lifecycle for a stall and raise/resolve skynet.alerts
 * accordingly (fingerprint `metric-retention-stall`, deduped like every other
 * background-job alert in this codebase — see lib/job-monitor.ts,
 * lib/snapshot-watchdog.ts, lib/config-drift.ts). Never throws: an unmeasured
 * result (migration not applied, or a probe query failing) resolves any open
 * alert rather than leaving a stale one active on a database that can't be
 * assessed.
 */
export async function checkMetricRetentionStall(
  q: QueryFn,
  cfg: MetricRetentionConfig,
  stallCfg: RetentionStallConfig = retentionStallConfigFromEnv(),
  nowMs: number = Date.now()
): Promise<RetentionStallCheckResult> {
  const status = await assessCurrentRetentionStall(q, cfg, stallCfg, nowMs);

  let alerted = false;
  let resolved = false;
  if (status.measured && status.stalled) {
    alerted = await raiseRetentionStallAlert(q, status);
  } else {
    resolved = await resolveRetentionStallAlert(q);
  }

  return { ...status, alerted, resolved };
}

/**
 * One lifecycle sweep: roll up aged raw samples, export aged rollups to the
 * cold tier, then assess (and alert on) a stall. Each pass is independent —
 * one failing never blocks the others; tolerates migration 198 not being
 * applied yet.
 */
export async function runMetricRetentionLifecycle(
  q: QueryFn,
  cfg: MetricRetentionConfig = retentionConfigFromEnv(),
  stallCfg: RetentionStallConfig = retentionStallConfigFromEnv()
): Promise<MetricRetentionRunResult> {
  let rollup: MetricRetentionRunResult['rollup'];
  try {
    rollup = await runRollupPass(q, cfg);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn('[MetricRetention] rollup pass failed (migration 198 applied?)', { message });
    rollup = { skipped: true, error: message };
  }
  // Prune AFTER the rollup, never before: the prune clamps itself to the
  // rollup frontier, so running it second means this sweep's fresh buckets are
  // already available to clamp against.
  let rawPrune: MetricRetentionRunResult['rawPrune'];
  try {
    rawPrune = await runRawPrunePass(q, cfg);
    if (rawPrune.deleted > 0) {
      logger.info('[MetricRetention] pruned raw samples past the hot window', {
        deleted: rawPrune.deleted,
        batches: rawPrune.batches,
        capped: rawPrune.capped,
        boundary: rawPrune.boundary,
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn('[MetricRetention] raw prune pass failed', { message });
    rawPrune = { skipped: true, error: message };
  }

  // #1093 — block_divergence_events had no retention; bounded batch per sweep.
  try {
    await q(
      `DELETE FROM skynet.block_divergence_events
         WHERE ctid IN (
           SELECT ctid FROM skynet.block_divergence_events
             WHERE detected_at < $1
             LIMIT $2
         )`,
      [new Date(Date.now() - cfg.rawHotRetentionDays * DAY_MS).toISOString(), RAW_PRUNE_BATCH_ROWS]
    );
  } catch (err) {
    logger.warn('[MetricRetention] divergence-event prune failed', {
      message: err instanceof Error ? err.message : String(err),
    });
  }

  const coldExport = await runColdExportPass(q, cfg);

  // Runs after cold export so a day exported earlier in this same sweep is
  // already visible in the manifest to the archived-safety-net branch.
  let warmPrune: MetricRetentionRunResult['warmPrune'];
  try {
    warmPrune = await runWarmPrunePass(q, cfg);
    if (warmPrune.deleted > 0) {
      logger.info('[MetricRetention] warm-tier prune pass complete', {
        mode: warmPrune.mode,
        deleted: warmPrune.deleted,
        batches: warmPrune.batches,
        capped: warmPrune.capped,
        boundary: warmPrune.boundary,
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn('[MetricRetention] warm prune pass failed', { message });
    warmPrune = { skipped: true, error: message };
  }

  let stall: MetricRetentionRunResult['stall'];
  try {
    stall = await checkMetricRetentionStall(q, cfg, stallCfg);
    if (stall.measured && stall.stalled) {
      logger.error('[MetricRetention] retention lifecycle stall detected', {
        reasons: stall.reasons,
        rollupLagHours: stall.rollupLagHours,
        rawRowsPastGraceBoundary: stall.rawRowsPastGraceBoundary,
      });
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn('[MetricRetention] stall check failed', { message });
    stall = { ...unmeasuredStallStatus(cfg, stallCfg, message), alerted: false, resolved: false };
  }

  return { rollup, rawPrune, coldExport, warmPrune, stall, ranAt: new Date().toISOString() };
}

// =============================================================================
// Read path: warm tier + cold tier
// =============================================================================

/** Warm-tier points for a node in [fromMs, toMs), from skynet.node_metrics_hourly. */
export async function queryRollupHistory(
  q: QueryFn,
  nodeId: string,
  fromMs: number,
  toMs: number
): Promise<MetricHistoryPoint[]> {
  const res = await q(
    `SELECT * FROM skynet.node_metrics_hourly
      WHERE node_id = $1 AND bucket >= $2 AND bucket < $3
      ORDER BY bucket ASC`,
    [nodeId, new Date(fromMs), new Date(toMs)]
  );
  return res.rows.map((r) => rollupRowToHistoryPoint(r));
}

export interface ColdTierExportRow {
  id: number;
  bucket_name: string;
  object_key: string;
  range_start: string;
  range_end: string;
  row_count: number;
  byte_size: number;
  sha256: string;
  exported_at: string;
}

/** Manifest entries whose [range_start, range_end) overlaps [fromMs, toMs). */
export async function listColdExports(
  q: QueryFn,
  fromMs: number,
  toMs: number
): Promise<ColdTierExportRow[]> {
  const res = await q(
    `SELECT * FROM skynet.cold_tier_exports
      WHERE range_start < $2 AND range_end > $1
      ORDER BY range_start ASC`,
    [new Date(fromMs), new Date(toMs)]
  );
  return res.rows;
}

const COLD_FETCH_TIMEOUT_MS = 20_000;

/** GET one object from the cold tier with SigV4. Throws on non-2xx. */
export async function getColdObject(cold: ColdTierConfig, key: string): Promise<string> {
  const sink = coldTierSinkConfig(cold);
  const target = buildS3ObjectTarget(sink, key);
  const sigHeaders = signSigV4({
    method: 'GET',
    host: target.host,
    canonicalUri: target.canonicalUri,
    region: sink.region,
    service: 's3',
    accessKeyId: sink.accessKeyId,
    secretAccessKey: sink.secretAccessKey,
  });
  const res = await fetch(target.url, {
    method: 'GET',
    headers: sigHeaders,
    signal: AbortSignal.timeout(COLD_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`cold-tier GET failed: HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  return res.text();
}

export interface ColdHistoryOptions {
  /** Injectable object GET (tests). Defaults to SigV4 GET against the configured tier. */
  getObject?: (key: string) => Promise<string>;
}

/**
 * Cold-tier points for a node in [fromMs, toMs): resolve overlapping days via
 * the manifest, fetch each NDJSON object, and filter to the node/range.
 * Returns [] when the cold tier is not configured. Manifest rows whose
 * objects fail to fetch are skipped (logged) so one missing object never
 * breaks the whole history query.
 */
export async function fetchColdHistory(
  q: QueryFn,
  cfg: MetricRetentionConfig,
  nodeId: string,
  fromMs: number,
  toMs: number,
  options: ColdHistoryOptions = {}
): Promise<MetricHistoryPoint[]> {
  if (!cfg.coldTier.enabled) return [];
  const getObject = options.getObject ?? ((key: string) => getColdObject(cfg.coldTier, key));
  const exports = await listColdExports(q, fromMs, toMs);
  const points: MetricHistoryPoint[] = [];
  for (const entry of exports) {
    let rows: Record<string, unknown>[];
    try {
      rows = parseRollupsNdjson(await getObject(entry.object_key));
    } catch (err) {
      logger.warn('[MetricRetention] cold-tier object unreadable; skipping', {
        objectKey: entry.object_key,
        message: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    for (const row of rows) {
      if (String(row.node_id) !== nodeId) continue;
      const bucketMs = new Date(String(row.bucket)).getTime();
      if (!Number.isFinite(bucketMs) || bucketMs < fromMs || bucketMs >= toMs) continue;
      points.push(rollupRowToHistoryPoint(row));
    }
  }
  return points;
}

// =============================================================================
// Status (for GET /api/v1/metrics/retention)
// =============================================================================

export interface MetricRetentionStatus {
  config: {
    rollupAfterHours: number;
    rawHotRetentionDays: number;
    rollupHotRetentionDays: number;
    deleteAfterExport: boolean;
    maxExportDaysPerRun: number;
    coldTier: {
      enabled: boolean;
      bucket: string;
      region: string;
      endpoint?: string;
      prefix: string;
      hasCredentials: boolean;
    };
  };
  warm: {
    available: boolean;
    rollupRows: number;
    nodes: number;
    oldestBucket: string | null;
    newestBucket: string | null;
  };
  cold: {
    available: boolean;
    exports: number;
    rows: number;
    bytes: number;
    oldestRange: string | null;
    newestRange: string | null;
    lastExportedAt: string | null;
    /**
     * Whether the cold tier can actually export right now (#886). `measured:
     * false` names the exact missing env var(s) via coldTierUnconfiguredReason
     * rather than leaving `config.coldTier.enabled: false` to speak for
     * itself — follows the lib/measured-contract.ts convention.
     */
    exportCapability: Measured<true>;
    /**
     * Warm-tier rollup days past the export window with no manifest row yet.
     * Always computed when the warm tier is reachable — including while the
     * cold tier is unconfigured — so unbounded warm-tier growth is visible
     * instead of silent (#886). `null` only when node_metrics_hourly itself
     * is unreachable (migration 198 not applied) or the probe query failed.
     */
    pendingExportDays: number | null;
  };
  /** Retention lifecycle stall assessment (#886) — see assessCurrentRetentionStall. */
  stall: RetentionStallStatus;
  checkedAt: string;
}

/** Lifecycle status snapshot; tolerates migration 198 not being applied. */
export async function getMetricRetentionStatus(
  q: QueryFn,
  cfg: MetricRetentionConfig = retentionConfigFromEnv()
): Promise<MetricRetentionStatus> {
  const exportCapability: Measured<true> = cfg.coldTier.enabled
    ? measuredValue(true)
    : unmeasured(coldTierUnconfiguredReason(cfg.coldTier) ?? 'cold-tier export disabled');

  const status: MetricRetentionStatus = {
    config: {
      rollupAfterHours: cfg.rollupAfterHours,
      rawHotRetentionDays: cfg.rawHotRetentionDays,
      rollupHotRetentionDays: cfg.rollupHotRetentionDays,
      deleteAfterExport: cfg.deleteAfterExport,
      maxExportDaysPerRun: cfg.maxExportDaysPerRun,
      coldTier: {
        enabled: cfg.coldTier.enabled,
        bucket: cfg.coldTier.bucket,
        region: cfg.coldTier.region,
        ...(cfg.coldTier.endpoint !== undefined && { endpoint: cfg.coldTier.endpoint }),
        prefix: cfg.coldTier.prefix,
        hasCredentials: cfg.coldTier.accessKeyId !== '' && cfg.coldTier.secretAccessKey !== '',
      },
    },
    warm: { available: false, rollupRows: 0, nodes: 0, oldestBucket: null, newestBucket: null },
    cold: {
      available: false,
      exports: 0,
      rows: 0,
      bytes: 0,
      oldestRange: null,
      newestRange: null,
      lastExportedAt: null,
      exportCapability,
      pendingExportDays: null,
    },
    stall: await assessCurrentRetentionStall(q, cfg).catch((err) =>
      unmeasuredStallStatus(cfg, retentionStallConfigFromEnv(), err instanceof Error ? err.message : String(err))
    ),
    checkedAt: new Date().toISOString(),
  };

  try {
    const warm = await q(
      `SELECT COUNT(*)::BIGINT AS rows, COUNT(DISTINCT node_id)::BIGINT AS nodes,
              MIN(bucket) AS oldest, MAX(bucket) AS newest
         FROM skynet.node_metrics_hourly`
    );
    status.warm = {
      available: true,
      rollupRows: Number(warm.rows[0]?.rows ?? 0),
      nodes: Number(warm.rows[0]?.nodes ?? 0),
      oldestBucket: warm.rows[0]?.oldest ? new Date(warm.rows[0].oldest).toISOString() : null,
      newestBucket: warm.rows[0]?.newest ? new Date(warm.rows[0].newest).toISOString() : null,
    };

    // Backlog visibility regardless of whether the cold tier is configured —
    // this is what makes warm-tier growth observable instead of silent (#886).
    try {
      const pending = await queryPendingColdExportDays(q, cfg, Date.now());
      status.cold.pendingExportDays = pending.length;
    } catch {
      // cold_tier_exports manifest not applied yet — leave null (unknown), never fabricate 0.
    }
  } catch {
    // migration 198 not applied yet
  }

  try {
    const cold = await q(
      `SELECT COUNT(*)::BIGINT AS exports, COALESCE(SUM(row_count), 0)::BIGINT AS rows,
              COALESCE(SUM(byte_size), 0)::BIGINT AS bytes,
              MIN(range_start) AS oldest, MAX(range_end) AS newest, MAX(exported_at) AS last_export
         FROM skynet.cold_tier_exports`
    );
    status.cold.available = true;
    status.cold.exports = Number(cold.rows[0]?.exports ?? 0);
    status.cold.rows = Number(cold.rows[0]?.rows ?? 0);
    status.cold.bytes = Number(cold.rows[0]?.bytes ?? 0);
    status.cold.oldestRange = cold.rows[0]?.oldest ? new Date(cold.rows[0].oldest).toISOString() : null;
    status.cold.newestRange = cold.rows[0]?.newest ? new Date(cold.rows[0].newest).toISOString() : null;
    status.cold.lastExportedAt = cold.rows[0]?.last_export
      ? new Date(cold.rows[0].last_export).toISOString()
      : null;
  } catch {
    // migration 198 not applied yet
  }

  return status;
}
