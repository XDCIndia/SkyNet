/**
 * Issue #681 — Metric retention lifecycle: 1h downsampling rollups + S3 cold tier.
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
 * Knobs (all optional):
 *   METRICS_ROLLUP_AFTER_HOURS            — raw→rollup age (default 24)
 *   METRICS_RAW_HOT_RETENTION_DAYS        — raw hot window (default 90, matches migration 018)
 *   METRICS_ROLLUP_HOT_RETENTION_DAYS     — warm window before cold export (default 90)
 *   METRICS_COLD_TIER_BUCKET / _REGION / _ENDPOINT / _PREFIX
 *   METRICS_COLD_TIER_ACCESS_KEY_ID / _SECRET_ACCESS_KEY — cold tier on when bucket+keys set
 *   METRICS_COLD_DELETE_AFTER_EXPORT      — drop exported rollups from warm tier (default true)
 *   METRICS_COLD_EXPORT_MAX_DAYS_PER_RUN  — export budget per sweep (default 7)
 */

import crypto from 'crypto';
import { logger } from '@/lib/logger';
import { putS3Object, signSigV4, buildS3ObjectTarget, type S3SinkConfig } from '@/lib/replication-sinks';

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
}

export interface ColdExportOptions {
  /** Injectable object PUT (tests). Defaults to SigV4 PUT against the configured tier. */
  putObject?: (key: string, body: string) => Promise<void>;
  nowMs?: number;
}

/**
 * Export warm-tier rollups past the warm window to the cold tier, one NDJSON
 * object per UTC day. Per day: PUT object → write manifest row → (optionally)
 * delete the warm rows. A failure at any step stops before the delete, so a
 * rerun re-exports the same deterministic key idempotently. Never throws on a
 * missing cold-tier config — exporting is strictly auxiliary.
 */
export async function runColdExportPass(
  q: QueryFn,
  cfg: MetricRetentionConfig,
  options: ColdExportOptions = {}
): Promise<ColdExportPassResult> {
  const result: ColdExportPassResult = { enabled: cfg.coldTier.enabled, exported: [], pendingDays: 0 };
  if (!cfg.coldTier.enabled) return result;

  const nowMs = options.nowMs ?? Date.now();
  const warmBoundary = new Date(retentionBoundaries(cfg, nowMs).rollupHotBoundaryMs);
  const sink = coldTierSinkConfig(cfg.coldTier);
  const putObject =
    options.putObject ??
    ((key: string, body: string) => putS3Object(sink, key, body, 'application/x-ndjson'));

  try {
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
    if (days.length === 0) return result;

    // Skip days already exported (manifest dedupe).
    const keys = days.map((d) => buildColdObjectKey(cfg.coldTier.prefix, d));
    const exportedRes = await q(
      `SELECT object_key FROM skynet.cold_tier_exports WHERE object_key = ANY($1)`,
      [keys]
    );
    const alreadyExported = new Set(exportedRes.rows.map((r) => r.object_key as string));
    const pending = days.filter((d, i) => !alreadyExported.has(keys[i]!));
    result.pendingDays = pending.length;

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

/**
 * One lifecycle sweep: roll up aged raw samples, then export aged rollups to
 * the cold tier. The rollup failure never blocks the export pass and vice
 * versa; tolerates migration 198 not being applied yet.
 */
export async function runMetricRetentionLifecycle(
  q: QueryFn,
  cfg: MetricRetentionConfig = retentionConfigFromEnv()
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

  const coldExport = await runColdExportPass(q, cfg);
  return { rollup, rawPrune, coldExport, ranAt: new Date().toISOString() };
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
  };
  checkedAt: string;
}

/** Lifecycle status snapshot; tolerates migration 198 not being applied. */
export async function getMetricRetentionStatus(
  q: QueryFn,
  cfg: MetricRetentionConfig = retentionConfigFromEnv()
): Promise<MetricRetentionStatus> {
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
    },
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
    status.cold = {
      available: true,
      exports: Number(cold.rows[0]?.exports ?? 0),
      rows: Number(cold.rows[0]?.rows ?? 0),
      bytes: Number(cold.rows[0]?.bytes ?? 0),
      oldestRange: cold.rows[0]?.oldest ? new Date(cold.rows[0].oldest).toISOString() : null,
      newestRange: cold.rows[0]?.newest ? new Date(cold.rows[0].newest).toISOString() : null,
      lastExportedAt: cold.rows[0]?.last_export ? new Date(cold.rows[0].last_export).toISOString() : null,
    };
  } catch {
    // migration 198 not applied yet
  }

  return status;
}
