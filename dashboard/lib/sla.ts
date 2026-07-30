/**
 * SLA & Compliance Reporting Suite — Issue #435
 *
 * Operators define service level objectives in skynet.sla_definitions
 * (migration 154): a metric observed on skynet.node_metrics
 * (availability / sync_percent / rpc_latency_ms / peer_count), a comparator +
 * threshold classifying each sample as passing, and a target attainment
 * percentage over a rolling window. node_id NULL means fleet-wide.
 *
 * evaluateSla() / evaluateAllSlas() (run by /api/cron/sla-check and by the
 * authenticated list endpoint) compute attainment for the trailing window,
 * persist failing windows to skynet.sla_breaches (deduped on
 * (sla_id, window_end)) and raise/resolve a deduped skynet.alerts row
 * (fingerprint sla-breach-<id>) — same convention as lib/heartbeat-monitors.
 *
 * generateReport() builds a compliance report over an arbitrary period
 * (single SLA or consolidated fleet-wide), persists its summary to
 * skynet.sla_reports, and is the source for the white-label CSV/PDF exports
 * (buildReportCsv / buildReportPdf). Branding is operator-configurable via
 * SLA_REPORT_ORG_NAME / SLA_REPORT_ACCENT / SLA_REPORT_FOOTER so exported
 * documents carry the operator's identity, not SkyNet's.
 *
 * All mutating API routes also append to the compliance audit trail
 * (services/compliance-log.ts).
 */

import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { HOST_TELEMETRY_SQL } from '@/lib/node-metrics-stream';

// ─────────────────────────────────────────────────────────────
// Types & constants
// ─────────────────────────────────────────────────────────────

export const SLA_METRICS = ['availability', 'sync_percent', 'rpc_latency_ms', 'peer_count'] as const;
export type SlaMetric = (typeof SLA_METRICS)[number];

export type SlaComparator = 'gte' | 'lte';
export const SLA_COMPARATORS: readonly SlaComparator[] = ['gte', 'lte'];

export type ReportSchedule = 'none' | 'daily' | 'weekly' | 'monthly';
export const REPORT_SCHEDULES: readonly ReportSchedule[] = ['none', 'daily', 'weekly', 'monthly'];

export interface SlaDefinition {
  id: number;
  name: string;
  description: string | null;
  /** null = fleet-wide (all nodes' samples count) */
  nodeId: string | null;
  metric: SlaMetric;
  comparator: SlaComparator;
  threshold: number;
  targetPercent: number;
  windowSeconds: number;
  reportSchedule: ReportSchedule;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface SlaBreach {
  id: number;
  slaId: number;
  windowStart: string;
  windowEnd: string;
  targetPercent: number;
  attainedPercent: number;
  sampleCount: number;
  passingCount: number;
  status: 'open' | 'resolved';
  detectedAt: string;
  resolvedAt: string | null;
}

export interface CreateSlaInput {
  name: string;
  description?: string;
  nodeId?: string | null;
  metric: SlaMetric;
  comparator: SlaComparator;
  threshold: number;
  targetPercent: number;
  windowSeconds: number;
  reportSchedule?: ReportSchedule;
}

export type UpdateSlaInput = Partial<Omit<CreateSlaInput, 'name'> & { name: string; enabled: boolean }>;

export interface SlaEvaluation {
  slaId: number;
  windowStart: string;
  windowEnd: string;
  attainedPercent: number;
  sampleCount: number;
  passingCount: number;
  breached: boolean;
}

/** Bounds enforced on SLA configuration (mirror migration 154 CHECKs). */
export const MIN_WINDOW_SECONDS = 3600; // 1 hour
export const MAX_WINDOW_SECONDS = 90 * 24 * 3600; // 90 days
export const MAX_NAME_LENGTH = 200;

/**
 * Availability is measured in fixed buckets: a bucket passes when at least
 * one node_metrics row landed in it. 5 minutes matches the collector's
 * nominal cadence with room for jitter.
 */
export const AVAILABILITY_BUCKET_SECONDS = 300;

/** node_metrics column backing each value metric (availability is special). */
const METRIC_COLUMNS: Record<Exclude<SlaMetric, 'availability'>, string> = {
  sync_percent: 'sync_percent',
  rpc_latency_ms: 'rpc_latency_ms',
  peer_count: 'peer_count',
};

// ─────────────────────────────────────────────────────────────
// Pure evaluation logic (unit-testable)
// ─────────────────────────────────────────────────────────────

/** Does one observed value satisfy the SLA threshold? */
export function passesThreshold(value: number, comparator: SlaComparator, threshold: number): boolean {
  return comparator === 'gte' ? value >= threshold : value <= threshold;
}

/**
 * Attainment percentage over a window, rounded to 2 decimals. A window with
 * zero samples attains 0% — a node that reports nothing meets nothing, and
 * silently absent telemetry must not read as compliant.
 */
export function computeAttainment(sampleCount: number, passingCount: number): number {
  if (sampleCount <= 0) return 0;
  const bounded = Math.min(Math.max(passingCount, 0), sampleCount);
  return Math.round((bounded / sampleCount) * 10000) / 100;
}

/** An SLA is breached when attainment falls strictly below the target. */
export function isBreached(attainedPercent: number, targetPercent: number): boolean {
  return attainedPercent < targetPercent;
}

export interface PeriodBounds {
  start: Date;
  end: Date;
}

/**
 * Most recent COMPLETED reporting period for a schedule, in UTC:
 *   daily   — yesterday 00:00 → today 00:00
 *   weekly  — previous ISO week (Monday 00:00 → Monday 00:00)
 *   monthly — previous calendar month (1st 00:00 → 1st 00:00)
 * Returns null for 'none'.
 */
export function periodBounds(schedule: Exclude<ReportSchedule, 'none'>, now: Date): PeriodBounds {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const d = now.getUTCDate();

  if (schedule === 'daily') {
    const end = new Date(Date.UTC(y, m, d));
    return { start: new Date(end.getTime() - 24 * 3600 * 1000), end };
  }
  if (schedule === 'weekly') {
    // ISO week: Monday is day 1 (getUTCDay: Sunday=0 … Saturday=6).
    const day = now.getUTCDay();
    const daysSinceMonday = (day + 6) % 7;
    const end = new Date(Date.UTC(y, m, d - daysSinceMonday));
    return { start: new Date(end.getTime() - 7 * 24 * 3600 * 1000), end };
  }
  // monthly
  const end = new Date(Date.UTC(y, m, 1));
  return { start: new Date(Date.UTC(y, m - 1, 1)), end };
}

/** Validate creation/update input; returns an error string or null. */
export function validateSlaInput(input: {
  name?: unknown;
  metric?: unknown;
  comparator?: unknown;
  threshold?: unknown;
  targetPercent?: unknown;
  windowSeconds?: unknown;
  reportSchedule?: unknown;
  nodeId?: unknown;
}): string | null {
  if (input.name !== undefined) {
    if (typeof input.name !== 'string' || input.name.trim().length === 0 || input.name.length > MAX_NAME_LENGTH) {
      return `name is required (1-${MAX_NAME_LENGTH} chars)`;
    }
  }
  if (input.metric !== undefined && !SLA_METRICS.includes(input.metric as SlaMetric)) {
    return `metric must be one of: ${SLA_METRICS.join(', ')}`;
  }
  if (input.comparator !== undefined && !SLA_COMPARATORS.includes(input.comparator as SlaComparator)) {
    return `comparator must be one of: ${SLA_COMPARATORS.join(', ')}`;
  }
  if (input.threshold !== undefined) {
    const t = Number(input.threshold);
    if (!Number.isFinite(t)) return 'threshold must be a finite number';
  }
  if (input.targetPercent !== undefined) {
    const p = Number(input.targetPercent);
    if (!Number.isFinite(p) || p <= 0 || p > 100) return 'targetPercent must be in (0, 100]';
  }
  if (input.windowSeconds !== undefined) {
    const w = Number(input.windowSeconds);
    if (!Number.isInteger(w) || w < MIN_WINDOW_SECONDS || w > MAX_WINDOW_SECONDS) {
      return `windowSeconds must be an integer between ${MIN_WINDOW_SECONDS} and ${MAX_WINDOW_SECONDS}`;
    }
  }
  if (input.reportSchedule !== undefined && !REPORT_SCHEDULES.includes(input.reportSchedule as ReportSchedule)) {
    return `reportSchedule must be one of: ${REPORT_SCHEDULES.join(', ')}`;
  }
  if (input.nodeId !== undefined && input.nodeId !== null) {
    if (typeof input.nodeId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.nodeId)) {
      return 'nodeId must be a UUID or null';
    }
  }
  return null;
}

// ─────────────────────────────────────────────────────────────
// Row mapping
// ─────────────────────────────────────────────────────────────

function mapDefinition(row: any): SlaDefinition {
  return {
    id: Number(row.id),
    name: row.name,
    description: row.description ?? null,
    nodeId: row.node_id ?? null,
    metric: row.metric,
    comparator: row.comparator,
    threshold: Number(row.threshold),
    targetPercent: Number(row.target_percent),
    windowSeconds: Number(row.window_seconds),
    reportSchedule: row.report_schedule,
    enabled: Boolean(row.enabled),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function mapBreach(row: any): SlaBreach {
  return {
    id: Number(row.id),
    slaId: Number(row.sla_id),
    windowStart: new Date(row.window_start).toISOString(),
    windowEnd: new Date(row.window_end).toISOString(),
    targetPercent: Number(row.target_percent),
    attainedPercent: Number(row.attained_percent),
    sampleCount: Number(row.sample_count),
    passingCount: Number(row.passing_count),
    status: row.status,
    detectedAt: new Date(row.detected_at).toISOString(),
    resolvedAt: row.resolved_at ? new Date(row.resolved_at).toISOString() : null,
  };
}

// ─────────────────────────────────────────────────────────────
// Definition CRUD
// ─────────────────────────────────────────────────────────────

/** Create an SLA definition. Throws on unique violation (name taken). */
export async function createSla(input: CreateSlaInput): Promise<SlaDefinition> {
  const result = await query(
    `INSERT INTO skynet.sla_definitions
       (name, description, node_id, metric, comparator, threshold,
        target_percent, window_seconds, report_schedule)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     RETURNING *`,
    [
      input.name.trim(),
      input.description ?? null,
      input.nodeId ?? null,
      input.metric,
      input.comparator,
      input.threshold,
      input.targetPercent,
      input.windowSeconds,
      input.reportSchedule ?? 'none',
    ]
  );
  return mapDefinition(result.rows[0]);
}

/** List all SLA definitions, ordered by name. */
export async function listSlas(): Promise<SlaDefinition[]> {
  const result = await query(`SELECT * FROM skynet.sla_definitions ORDER BY name`);
  return result.rows.map(mapDefinition);
}

/** Fetch one definition by id, or null. */
export async function getSla(id: number): Promise<SlaDefinition | null> {
  const result = await query(`SELECT * FROM skynet.sla_definitions WHERE id = $1`, [id]);
  return result.rows.length ? mapDefinition(result.rows[0]) : null;
}

/** Patch a definition; returns the updated row, or null when id is unknown. */
export async function updateSla(id: number, patch: UpdateSlaInput): Promise<SlaDefinition | null> {
  const sets: string[] = [];
  const params: unknown[] = [];

  const add = (column: string, value: unknown) => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };

  if (patch.name !== undefined) add('name', patch.name.trim());
  if (patch.description !== undefined) add('description', patch.description ?? null);
  if (patch.nodeId !== undefined) add('node_id', patch.nodeId ?? null);
  if (patch.metric !== undefined) add('metric', patch.metric);
  if (patch.comparator !== undefined) add('comparator', patch.comparator);
  if (patch.threshold !== undefined) add('threshold', patch.threshold);
  if (patch.targetPercent !== undefined) add('target_percent', patch.targetPercent);
  if (patch.windowSeconds !== undefined) add('window_seconds', patch.windowSeconds);
  if (patch.reportSchedule !== undefined) add('report_schedule', patch.reportSchedule);
  if (patch.enabled !== undefined) add('enabled', patch.enabled);

  if (sets.length === 0) return getSla(id);
  sets.push('updated_at = NOW()');

  params.push(id);
  const result = await query(
    `UPDATE skynet.sla_definitions SET ${sets.join(', ')} WHERE id = $${params.length} RETURNING *`,
    params
  );
  return result.rows.length ? mapDefinition(result.rows[0]) : null;
}

/** Delete a definition (breaches and reports cascade). Returns false when unknown. */
export async function deleteSla(id: number): Promise<boolean> {
  const result = await query(`DELETE FROM skynet.sla_definitions WHERE id = $1 RETURNING id`, [id]);
  return result.rows.length > 0;
}

// ─────────────────────────────────────────────────────────────
// Breach history
// ─────────────────────────────────────────────────────────────

export interface BreachFilters {
  limit?: number;
  offset?: number;
  status?: 'open' | 'resolved';
}

/** Breach history for one SLA, newest window first. */
export async function listBreaches(
  slaId: number,
  filters: BreachFilters = {}
): Promise<{ breaches: SlaBreach[]; total: number }> {
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 500);
  const offset = Math.max(filters.offset ?? 0, 0);

  const where = ['sla_id = $1'];
  const params: unknown[] = [slaId];
  if (filters.status) {
    params.push(filters.status);
    where.push(`status = $${params.length}`);
  }

  const result = await query(
    `SELECT *, COUNT(*) OVER () AS total_count
       FROM skynet.sla_breaches
      WHERE ${where.join(' AND ')}
      ORDER BY window_end DESC, id DESC
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset]
  );
  return {
    breaches: result.rows.map(mapBreach),
    total: result.rows.length ? Number(result.rows[0].total_count) : 0,
  };
}

/** Breaches for one SLA overlapping [start, end), for report generation. */
export async function breachesInPeriod(
  slaId: number,
  start: Date,
  end: Date
): Promise<SlaBreach[]> {
  const result = await query(
    `SELECT * FROM skynet.sla_breaches
      WHERE sla_id = $1 AND window_start < $3 AND window_end > $2
      ORDER BY window_end ASC`,
    [slaId, start.toISOString(), end.toISOString()]
  );
  return result.rows.map(mapBreach);
}

// ─────────────────────────────────────────────────────────────
// Evaluation (breach detection + alerting)
// ─────────────────────────────────────────────────────────────

/**
 * Count samples and passing samples for a definition over [start, end).
 * Availability counts occupied 5-minute buckets against the total number of
 * buckets in the window; value metrics count non-null column values.
 */
export async function sampleCounts(
  def: Pick<SlaDefinition, 'metric' | 'comparator' | 'threshold' | 'nodeId'>,
  start: Date,
  end: Date
): Promise<{ sampleCount: number; passingCount: number }> {
  const nodeFilter = def.nodeId ? 'AND node_id = $3' : '';
  const params: unknown[] = def.nodeId
    ? [start.toISOString(), end.toISOString(), def.nodeId]
    : [start.toISOString(), end.toISOString()];

  // #886: node_metrics is two streams (ethstats per-block chain events +
  // collector/agent host telemetry) sharing one schema. A per-node SLA
  // (nodeFilter set) is already scoped correctly — a node currently writes
  // only one stream, so filtering by node_id naturally isolates it. A
  // FLEET-WIDE SLA (node_id NULL, nodeFilter empty) has no such anchor: an
  // unfiltered scan mixes ~4.7M/day chain-event rows from ~400+ ethstats
  // peers with a few hundred/day host-telemetry rows from a handful of
  // agent-managed nodes. Two concrete failures this caused before this
  // filter: (1) a fleet-wide "availability" SLA would read ~100% even if
  // every agent-managed node were completely down, because ethstats keeps
  // writing regardless; (2) a fleet-wide sync_percent/peer_count/
  // rpc_latency_ms SLA's attainment was ~99.98% determined by ethstats'
  // per-block values, silently swamping any signal from the actual
  // monitored hosts. An SLA is inherently an operational/host-health
  // question, so fleet-wide SLAs are scoped to the host-telemetry stream;
  // this has no effect on per-node SLAs (see above).
  const streamFilter = def.nodeId ? '' : `AND ${HOST_TELEMETRY_SQL}`;

  if (def.metric === 'availability') {
    // #805: a scalar `COUNT(DISTINCT to_timestamp(expr))` forces Postgres to
    // sort every row in the window to de-duplicate bucket values before it
    // can count them — verified via EXPLAIN (ANALYZE, BUFFERS) to spill a
    // ~95-118MB external merge sort for a fleet-wide multi-day window (3.8M+
    // rows). Grouping in a subquery and counting the groups is the identical
    // computation (same set of occupied buckets, same count — verified
    // against the old query on live data), but it lets the planner use a
    // HashAggregate instead: the number of distinct buckets is bounded by
    // (window / bucket size), not by row count, so the hash table stays
    // small and in-memory regardless of how large node_metrics grows.
    const result = await query(
      `SELECT COUNT(*) AS occupied_buckets FROM (
         SELECT floor(extract(epoch from collected_at) / ${AVAILABILITY_BUCKET_SECONDS}) AS bucket
           FROM skynet.node_metrics
          WHERE collected_at >= $1 AND collected_at < $2 ${nodeFilter} ${streamFilter}
          GROUP BY bucket
       ) occupied`,
      params
    );
    const windowSeconds = Math.max(0, (end.getTime() - start.getTime()) / 1000);
    const totalBuckets = Math.floor(windowSeconds / AVAILABILITY_BUCKET_SECONDS);
    return { sampleCount: totalBuckets, passingCount: Number(result.rows[0]?.occupied_buckets ?? 0) };
  }

  const column = METRIC_COLUMNS[def.metric];
  // comparator comes from validated own code ('gte' | 'lte'), never raw input.
  const op = def.comparator === 'gte' ? '>=' : '<=';
  const thresholdParam = params.length + 1;
  const result = await query(
    `SELECT COUNT(${column}) AS sample_count,
            COUNT(*) FILTER (WHERE ${column} ${op} $${thresholdParam}) AS passing_count
       FROM skynet.node_metrics
      WHERE collected_at >= $1 AND collected_at < $2 ${nodeFilter} ${streamFilter}`,
    [...params, def.threshold]
  );
  return {
    sampleCount: Number(result.rows[0]?.sample_count ?? 0),
    passingCount: Number(result.rows[0]?.passing_count ?? 0),
  };
}

function breachFingerprint(slaId: number): string {
  return `sla-breach-${slaId}`;
}

async function resolveBreachAlert(slaId: number): Promise<void> {
  await query(
    `UPDATE skynet.alerts
        SET status = 'resolved', resolved_at = NOW()
      WHERE fingerprint = $1 AND status = 'active'`,
    [breachFingerprint(slaId)]
  ).catch(() => {}); // alerts table may not exist on older databases
}

/**
 * Evaluate one SLA over the trailing window ending at `now`. A failing
 * window records a breach (deduped on (sla_id, window_end)) and raises a
 * deduped alert; a passing window resolves any open breaches and the alert.
 */
export async function evaluateSla(def: SlaDefinition, now: Date = new Date()): Promise<SlaEvaluation> {
  const windowEnd = now;
  const windowStart = new Date(now.getTime() - def.windowSeconds * 1000);

  const { sampleCount, passingCount } = await sampleCounts(def, windowStart, windowEnd);
  const attainedPercent = computeAttainment(sampleCount, passingCount);
  const breached = isBreached(attainedPercent, def.targetPercent);

  if (breached) {
    await query(
      `INSERT INTO skynet.sla_breaches
         (sla_id, window_start, window_end, target_percent, attained_percent, sample_count, passing_count)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT ON CONSTRAINT sla_breaches_unique DO NOTHING`,
      [def.id, windowStart.toISOString(), windowEnd.toISOString(), def.targetPercent,
       attainedPercent, sampleCount, passingCount]
    );
    const message =
      `SLA "${def.name}" breached: ${def.metric} attained ${attainedPercent}% ` +
      `(target ${def.targetPercent}%) over the last ${def.windowSeconds}s ` +
      `(${passingCount}/${sampleCount} samples passing).`;
    await query(
      `INSERT INTO skynet.alerts
         (severity, title, message, status, fingerprint, triggered_at)
       VALUES ('critical', $1, $2, 'active', $3, NOW())
       ON CONFLICT (fingerprint) DO UPDATE SET
         message = EXCLUDED.message, triggered_at = NOW(), status = 'active'`,
      [`SLA breach: ${def.name}`, message, breachFingerprint(def.id)]
    ).catch((err) => {
      logger.warn('[SLA] Failed to raise breach alert', {
        sla: def.name,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  } else {
    await query(
      `UPDATE skynet.sla_breaches
          SET status = 'resolved', resolved_at = NOW()
        WHERE sla_id = $1 AND status = 'open'`,
      [def.id]
    );
    await resolveBreachAlert(def.id);
  }

  return {
    slaId: def.id,
    windowStart: windowStart.toISOString(),
    windowEnd: windowEnd.toISOString(),
    attainedPercent,
    sampleCount,
    passingCount,
    breached,
  };
}

/**
 * Evaluate every enabled SLA. Returns the evaluations; per-SLA failures are
 * logged and skipped so one bad definition cannot block the rest.
 */
export async function evaluateAllSlas(now: Date = new Date()): Promise<SlaEvaluation[]> {
  const defs = (await listSlas()).filter((d) => d.enabled);
  const evaluations: SlaEvaluation[] = [];
  for (const def of defs) {
    try {
      evaluations.push(await evaluateSla(def, now));
    } catch (err) {
      logger.error('[SLA] Evaluation failed', {
        sla: def.name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return evaluations;
}

// ─────────────────────────────────────────────────────────────
// Reports
// ─────────────────────────────────────────────────────────────

export type SlaReportStatus = 'met' | 'breached' | 'no_data';

export interface SlaReportEntry {
  slaId: number;
  name: string;
  nodeId: string | null;
  metric: SlaMetric;
  comparator: SlaComparator;
  threshold: number;
  targetPercent: number;
  attainedPercent: number | null;
  sampleCount: number;
  passingCount: number;
  breachCount: number;
  openBreaches: number;
  status: SlaReportStatus;
  breaches: SlaBreach[];
}

export interface SlaReportData {
  scope: 'sla' | 'fleet';
  generatedAt: string;
  periodStart: string;
  periodEnd: string;
  slas: SlaReportEntry[];
}

export interface StoredReport {
  id: number;
  slaId: number | null;
  schedule: 'ad_hoc' | Exclude<ReportSchedule, 'none'>;
  periodStart: string;
  periodEnd: string;
  attainedPercent: number | null;
  breachCount: number;
  summary: SlaReportData;
  generatedAt: string;
}

function mapReport(row: any): StoredReport {
  return {
    id: Number(row.id),
    slaId: row.sla_id == null ? null : Number(row.sla_id),
    schedule: row.schedule,
    periodStart: new Date(row.period_start).toISOString(),
    periodEnd: new Date(row.period_end).toISOString(),
    attainedPercent: row.attained_percent == null ? null : Number(row.attained_percent),
    breachCount: Number(row.breach_count),
    summary: row.summary,
    generatedAt: new Date(row.generated_at).toISOString(),
  };
}

/**
 * Build a compliance report over [periodStart, periodEnd): for each in-scope
 * definition, attainment over the period plus the breach history overlapping
 * it. Pass `slaId` for a single-SLA report or null for a consolidated
 * fleet-wide report over every enabled definition. The summary is persisted
 * to skynet.sla_reports (idempotent per (sla_id, schedule, period)).
 */
export async function generateReport(
  slaId: number | null,
  periodStart: Date,
  periodEnd: Date,
  schedule: StoredReport['schedule'] = 'ad_hoc',
  now: Date = new Date()
): Promise<StoredReport> {
  const defs = slaId != null
    ? [await getSla(slaId)].filter((d): d is SlaDefinition => d != null)
    : (await listSlas()).filter((d) => d.enabled);
  if (slaId != null && defs.length === 0) {
    throw new Error(`SLA definition ${slaId} not found`);
  }

  const entries: SlaReportEntry[] = [];
  for (const def of defs) {
    const { sampleCount, passingCount } = await sampleCounts(def, periodStart, periodEnd);
    const breaches = await breachesInPeriod(def.id, periodStart, periodEnd);
    const attainedPercent = sampleCount > 0 ? computeAttainment(sampleCount, passingCount) : null;
    const status: SlaReportStatus =
      attainedPercent == null ? 'no_data'
      : isBreached(attainedPercent, def.targetPercent) ? 'breached'
      : 'met';
    entries.push({
      slaId: def.id,
      name: def.name,
      nodeId: def.nodeId,
      metric: def.metric,
      comparator: def.comparator,
      threshold: def.threshold,
      targetPercent: def.targetPercent,
      attainedPercent,
      sampleCount,
      passingCount,
      breachCount: breaches.length,
      openBreaches: breaches.filter((b) => b.status === 'open').length,
      status,
      breaches,
    });
  }

  const summary: SlaReportData = {
    scope: slaId != null ? 'sla' : 'fleet',
    generatedAt: now.toISOString(),
    periodStart: periodStart.toISOString(),
    periodEnd: periodEnd.toISOString(),
    slas: entries,
  };

  // Fleet attainment = worst (minimum) per-SLA attainment — a fleet report
  // must surface the weakest objective, not average it away.
  const attainedValues = entries.map((e) => e.attainedPercent).filter((v): v is number => v != null);
  const attainedPercent = attainedValues.length ? Math.min(...attainedValues) : null;
  const breachCount = entries.reduce((acc, e) => acc + e.breachCount, 0);

  const result = await query(
    `INSERT INTO skynet.sla_reports
       (sla_id, schedule, period_start, period_end, attained_percent, breach_count, summary)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING *`,
    [slaId, schedule, periodStart.toISOString(), periodEnd.toISOString(),
     attainedPercent, breachCount, JSON.stringify(summary)]
  );
  return mapReport(result.rows[0]);
}

/** Recent stored reports (newest first), optionally filtered to one SLA. */
export async function listReports(slaId?: number, limit = 20): Promise<StoredReport[]> {
  const capped = Math.min(Math.max(limit, 1), 100);
  const result = slaId != null
    ? await query(
        `SELECT * FROM skynet.sla_reports WHERE sla_id = $1
          ORDER BY generated_at DESC LIMIT $2`,
        [slaId, capped]
      )
    : await query(
        `SELECT * FROM skynet.sla_reports ORDER BY generated_at DESC LIMIT $1`,
        [capped]
      );
  return result.rows.map(mapReport);
}

/**
 * Generate any due scheduled reports: for each definition with a
 * daily/weekly/monthly schedule, the most recent completed period gets a
 * report when none exists yet. Returns the generated reports.
 */
export async function runScheduledReports(now: Date = new Date()): Promise<StoredReport[]> {
  const defs = (await listSlas()).filter((d) => d.enabled && d.reportSchedule !== 'none');
  const generated: StoredReport[] = [];

  for (const def of defs) {
    const schedule = def.reportSchedule as Exclude<ReportSchedule, 'none'>;
    const { start, end } = periodBounds(schedule, now);
    const existing = await query(
      `SELECT id FROM skynet.sla_reports
        WHERE sla_id = $1 AND schedule = $2 AND period_start = $3 AND period_end = $4
        LIMIT 1`,
      [def.id, schedule, start.toISOString(), end.toISOString()]
    );
    if (existing.rows.length > 0) continue;
    try {
      generated.push(await generateReport(def.id, start, end, schedule, now));
    } catch (err) {
      logger.error('[SLA] Scheduled report failed', {
        sla: def.name,
        schedule,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return generated;
}

// ─────────────────────────────────────────────────────────────
// CSV export
// ─────────────────────────────────────────────────────────────

export const SLA_REPORT_CSV_HEADERS = [
  'sla_name',
  'scope',
  'node_id',
  'metric',
  'comparator',
  'threshold',
  'target_percent',
  'attained_percent',
  'sample_count',
  'passing_count',
  'breach_count',
  'open_breaches',
  'status',
  'period_start',
  'period_end',
  'generated_at',
] as const;

/** Escape one CSV field per RFC 4180 (quotes, commas, CR/LF). */
export function csvEscapeField(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/** One CSV line per in-scope SLA entry (empty attained renders as ''). */
export function reportEntryToCsvLine(entry: SlaReportEntry, report: SlaReportData): string {
  return [
    entry.name,
    report.scope,
    entry.nodeId ?? 'fleet',
    entry.metric,
    entry.comparator,
    String(entry.threshold),
    String(entry.targetPercent),
    entry.attainedPercent == null ? '' : String(entry.attainedPercent),
    String(entry.sampleCount),
    String(entry.passingCount),
    String(entry.breachCount),
    String(entry.openBreaches),
    entry.status,
    report.periodStart,
    report.periodEnd,
    report.generatedAt,
  ]
    .map(csvEscapeField)
    .join(',');
}

/** Build a full CSV document for a report (header + one row per SLA). */
export function buildReportCsv(report: SlaReportData): string {
  const lines: string[] = [SLA_REPORT_CSV_HEADERS.join(',')];
  for (const entry of report.slas) {
    lines.push(reportEntryToCsvLine(entry, report));
  }
  return lines.join('\r\n') + '\r\n';
}

// ─────────────────────────────────────────────────────────────
// White-label PDF export (dependency-free, minimal PDF 1.4)
// ─────────────────────────────────────────────────────────────

export interface ReportBranding {
  orgName: string;
  /** RGB components in 0..1 */
  accent: [number, number, number];
  footer: string;
}

export const DEFAULT_BRAND_COLOR = '#2563eb';

/** Parse '#rrggbb' to RGB components in 0..1; null when malformed. */
export function parseHexColor(hex: string): [number, number, number] | null {
  const match = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  const hex6 = match?.[1];
  if (!hex6) return null;
  const n = parseInt(hex6, 16);
  return [((n >> 16) & 0xff) / 255, ((n >> 8) & 0xff) / 255, (n & 0xff) / 255];
}

/** White-label branding from the operator's environment. */
export function getReportBranding(): ReportBranding {
  return {
    orgName: process.env.SLA_REPORT_ORG_NAME?.trim() || 'XDC SkyNet',
    accent: parseHexColor(process.env.SLA_REPORT_ACCENT ?? '') ??
      parseHexColor(DEFAULT_BRAND_COLOR)!,
    footer: process.env.SLA_REPORT_FOOTER?.trim() ||
      'Generated by SkyNet SLA & Compliance Reporting (#435)',
  };
}

/**
 * Replace characters outside WinAnsi/latin-1 — the built-in Helvetica core
 * font cannot encode them, and emitting raw UTF-8 would corrupt the file.
 * Common typographic characters are mapped to ASCII approximations.
 */
export function sanitizePdfText(text: string): string {
  return text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
}

function escapePdfString(text: string): string {
  return sanitizePdfText(text).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

export interface PdfLine {
  text: string;
  bold?: boolean;
  size?: number;
}

const PDF_PAGE_WIDTH = 612; // US Letter
const PDF_PAGE_HEIGHT = 792;
const PDF_MARGIN = 54;
const PDF_LINE_HEIGHT = 14;
const PDF_BODY_LINES_PER_PAGE = Math.floor((PDF_PAGE_HEIGHT - 2 * PDF_MARGIN) / PDF_LINE_HEIGHT) - 6;

/**
 * Render lines as a multi-page PDF 1.4 document with a white-label header
 * (org name + accent rule) and footer. Pure function — unit tests verify the
 * structure and xref offsets.
 */
export function buildPdfDocument(title: string, lines: PdfLine[], branding: ReportBranding): Buffer {
  const pages: PdfLine[][] = [];
  for (let i = 0; i < lines.length; i += PDF_BODY_LINES_PER_PAGE) {
    pages.push(lines.slice(i, i + PDF_BODY_LINES_PER_PAGE));
  }
  if (pages.length === 0) pages.push([]);

  const [r, g, b] = branding.accent.map((c) => c.toFixed(3));

  const contentForPage = (pageLines: PdfLine[], pageNo: number): string => {
    const ops: string[] = [];
    // Header: org name + report title, then an accent rule.
    ops.push('BT /F2 16 Tf 0.2 0.2 0.2 rg 54 756 Td');
    ops.push(`(${escapePdfString(branding.orgName)}) Tj ET`);
    ops.push('BT /F1 11 Tf 0.4 0.4 0.4 rg 54 738 Td');
    ops.push(`(${escapePdfString(title)}) Tj ET`);
    ops.push(`${r} ${g} ${b} RG 2 w 54 728 m ${PDF_PAGE_WIDTH - PDF_MARGIN} 728 l S`);
    // Body.
    let y = 708;
    for (const line of pageLines) {
      const font = line.bold ? 'F2' : 'F1';
      const size = line.size ?? 10;
      ops.push(`BT /${font} ${size} Tf 0.15 0.15 0.15 rg 54 ${y} Td`);
      ops.push(`(${escapePdfString(line.text)}) Tj ET`);
      y -= PDF_LINE_HEIGHT;
    }
    // Footer.
    ops.push(`${r} ${g} ${b} RG 0.5 w 54 48 m ${PDF_PAGE_WIDTH - PDF_MARGIN} 48 l S`);
    ops.push('BT /F1 8 Tf 0.45 0.45 0.45 rg 54 36 Td');
    ops.push(`(${escapePdfString(`${branding.footer} — page ${pageNo}/${pages.length}`)}) Tj ET`);
    return ops.join('\n');
  };

  // Object layout: 1 catalog, 2 pages, 3 font-regular, 4 font-bold,
  // then per page: page object + content object.
  const objects: string[] = [];
  const pageObjectIds: number[] = [];
  for (let i = 0; i < pages.length; i++) {
    pageObjectIds.push(5 + i * 2);
  }

  objects[0] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[1] = `<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objects[2] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>';

  pages.forEach((pageLines, i) => {
    const pageId = 5 + i * 2;
    const contentId = pageId + 1;
    const stream = contentForPage(pageLines, i + 1);
    objects[pageId - 1] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PDF_PAGE_WIDTH} ${PDF_PAGE_HEIGHT}] ` +
      `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`;
    objects[contentId - 1] = `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`;
  });

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });

  const xrefOffset = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;

  return Buffer.from(pdf, 'latin1');
}

/** Flatten a report into display lines shared by the PDF and tests. */
export function reportToLines(report: SlaReportData): PdfLine[] {
  const lines: PdfLine[] = [
    { text: report.scope === 'fleet' ? 'Consolidated fleet SLA report' : 'SLA compliance report', bold: true, size: 12 },
    { text: `Period: ${report.periodStart} to ${report.periodEnd}` },
    { text: `Generated: ${report.generatedAt}` },
    { text: '' },
  ];

  for (const entry of report.slas) {
    const attained = entry.attainedPercent == null ? 'no data' : `${entry.attainedPercent}%`;
    lines.push({ text: `${entry.name} — ${entry.status.toUpperCase()}`, bold: true });
    lines.push({
      text:
        `  Metric: ${entry.metric} ${entry.comparator === 'gte' ? '>=' : '<='} ${entry.threshold} | ` +
        `Target: ${entry.targetPercent}% | Attained: ${attained} | ` +
        `Samples: ${entry.passingCount}/${entry.sampleCount} passing`,
    });
    lines.push({
      text: `  Breaches in period: ${entry.breachCount} (${entry.openBreaches} open) | Scope: ${entry.nodeId ?? 'fleet-wide'}`,
    });
    for (const breach of entry.breaches.slice(0, 10)) {
      lines.push({
        text:
          `    ${breach.windowStart} - ${breach.windowEnd}: attained ${breach.attainedPercent}% ` +
          `(target ${breach.targetPercent}%) [${breach.status}]`,
        size: 9,
      });
    }
    if (entry.breachCount > 10) {
      lines.push({ text: `    ... ${entry.breachCount - 10} more breaches omitted`, size: 9 });
    }
    lines.push({ text: '' });
  }

  if (report.slas.length === 0) {
    lines.push({ text: 'No SLA definitions in scope.' });
  }
  return lines;
}

/** Build the white-label PDF for a report. */
export function buildReportPdf(report: SlaReportData, branding: ReportBranding = getReportBranding()): Buffer {
  const title =
    report.scope === 'fleet'
      ? 'SLA & Compliance Report — Fleet'
      : `SLA & Compliance Report — ${report.slas[0]?.name ?? ''}`;
  return buildPdfDocument(title, reportToLines(report), branding);
}
