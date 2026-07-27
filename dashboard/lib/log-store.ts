/**
 * Issue #700: Node log shipping + centralized fleet log search.
 *
 * The agent (agent/logship.go) tails the XDC client's log file and POSTs
 * batches to /api/v1/logs/ingest:
 *
 *   {
 *     node_id: <uuid>,
 *     timestamp: <RFC3339 batch ship time>,
 *     source?: "xdc.log",
 *     entries: [{ ts: <RFC3339>, level: "INFO" | …, line: "…" }]
 *   }
 *
 * Rows land in skynet.node_logs (migration 126, extended by migration 185
 * with the agent-side `logged_at` timestamp and the tailed-file `source`).
 * GET /api/v1/fleet/logs runs fleet-wide searches over the stored rows with
 * keyset pagination (`before` cursor) so deep history scans stay cheap.
 */

import { z } from 'zod';

export const LOG_LEVELS = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** Mirror the agent-side caps (agent/logship.go) so oversized payloads 400. */
export const MAX_LINE_LENGTH = 2000;
export const MAX_BATCH_ENTRIES = 500;

export const DEFAULT_SEARCH_LIMIT = 100;
export const MAX_SEARCH_LIMIT = 500;

/** Wire format of one shipped log line. */
export const logEntrySchema = z.object({
  line: z.string().min(1).max(MAX_LINE_LENGTH),
  level: z.enum(LOG_LEVELS).optional(),
  ts: z.string().datetime({ offset: true }).optional(),
});

/** Wire format of the agent's log batch (snake_case, matching the Go agent). */
export const logBatchSchema = z.object({
  node_id: z.string().uuid({ message: 'node_id must be a valid UUID' }),
  timestamp: z.string().datetime({ offset: true }),
  source: z.string().max(200).optional(),
  entries: z.array(logEntrySchema).min(1).max(MAX_BATCH_ENTRIES),
});

export type LogBatchPayload = z.infer<typeof logBatchSchema>;

type QueryFn = (
  text: string,
  params?: unknown[]
) => Promise<{ rows: any[]; rowCount?: number | null }>;

/** True for the "table does not exist" error before migrations 126/182 run. */
export function isMissingLogTable(err: any): boolean {
  return err?.code === '42P01' || Boolean(err?.message?.includes('does not exist'));
}

/**
 * Insert one agent batch as a single multi-row INSERT. Returns the number of
 * stored entries. logged_at keeps the agent-side collection time — replayed
 * spool batches would otherwise be misordered by collected_at alone.
 */
export async function insertLogBatch(
  queryFn: QueryFn,
  batch: LogBatchPayload
): Promise<number> {
  const values: string[] = [];
  const params: unknown[] = [];
  batch.entries.forEach((entry, i) => {
    const base = i * 5;
    values.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}::timestamptz, $${base + 5})`);
    params.push(
      batch.node_id,
      entry.line,
      entry.level ?? 'INFO',
      entry.ts ?? null,
      batch.source ?? null
    );
  });

  await queryFn(
    `INSERT INTO skynet.node_logs (node_id, log_line, level, logged_at, source)
     VALUES ${values.join(', ')}`,
    params
  );
  return batch.entries.length;
}

/** Search filters accepted by the fleet log search endpoint. */
export interface FleetLogSearchParams {
  /** Substring match against the log line (case-insensitive). */
  q?: string;
  level?: LogLevel;
  nodeId?: string;
  /** ISO-8601 lower/upper bounds on collected_at (receipt time). */
  from?: string;
  to?: string;
  /** Keyset cursor from a previous response's nextBefore: '<collected_at>|<id>'. */
  before?: string;
  limit?: number;
}

export interface FleetLogRow {
  id: string;
  nodeId: string;
  nodeName: string | null;
  level: LogLevel;
  line: string;
  source: string | null;
  loggedAt: string | null;
  collectedAt: string;
}

/** Escape the LIKE wildcards so a literal %/_ in the query matches itself. */
export function escapeLikePattern(q: string): string {
  return q.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Build the parameterized fleet search query. Results are newest-first with
 * a (collected_at, id) keyset cursor — OFFSET-free, so deep history scans
 * don't degrade as the table grows.
 */
export function buildFleetLogSearch(p: FleetLogSearchParams): {
  text: string;
  params: unknown[];
} {
  const where: string[] = [];
  const params: unknown[] = [];

  if (p.q) {
    params.push(`%${escapeLikePattern(p.q)}%`);
    where.push(`l.log_line ILIKE $${params.length} ESCAPE '\\'`);
  }
  if (p.level) {
    params.push(p.level);
    where.push(`l.level = $${params.length}`);
  }
  if (p.nodeId) {
    params.push(p.nodeId);
    where.push(`l.node_id = $${params.length}`);
  }
  if (p.from) {
    params.push(p.from);
    where.push(`l.collected_at >= $${params.length}::timestamptz`);
  }
  if (p.to) {
    params.push(p.to);
    where.push(`l.collected_at <= $${params.length}::timestamptz`);
  }
  if (p.before) {
    const sep = p.before.indexOf('|');
    if (sep > 0) {
      params.push(p.before.slice(0, sep), p.before.slice(sep + 1));
      where.push(
        `(l.collected_at, l.id) < ($${params.length - 1}::timestamptz, $${params.length}::bigint)`
      );
    }
  }

  const limit = Math.min(Math.max(p.limit ?? DEFAULT_SEARCH_LIMIT, 1), MAX_SEARCH_LIMIT);
  params.push(limit + 1); // +1 row detects whether a next page exists

  const text = `
    SELECT l.id, l.node_id, n.name AS node_name, l.level, l.log_line, l.source,
           l.logged_at, l.collected_at
      FROM skynet.node_logs l
      LEFT JOIN skynet.nodes n ON n.id = l.node_id
      ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY l.collected_at DESC, l.id DESC
     LIMIT $${params.length}`;

  return { text, params };
}

export interface FleetLogSearchResult {
  logs: FleetLogRow[];
  /** Cursor for the next page; null when no further rows exist. */
  nextBefore: string | null;
}

/**
 * Run a fleet-wide log search. Joins skynet.nodes for the display name
 * (LEFT JOIN so rows survive a node being deregistered). The query function
 * returns rows directly (matching lib/db's queryAll).
 */
export async function searchFleetLogs(
  queryFn: (text: string, params?: unknown[]) => Promise<any[]>,
  p: FleetLogSearchParams
): Promise<FleetLogSearchResult> {
  const { text, params } = buildFleetLogSearch(p);
  const result = await queryFn(text, params);
  const limit = Math.min(Math.max(p.limit ?? DEFAULT_SEARCH_LIMIT, 1), MAX_SEARCH_LIMIT);

  let rows = result ?? [];
  let nextBefore: string | null = null;
  if (rows.length > limit) {
    rows = rows.slice(0, limit);
    const last = rows[rows.length - 1] as any;
    nextBefore = `${new Date(last.collected_at).toISOString()}|${last.id}`;
  }

  const logs: FleetLogRow[] = rows.map((r: any) => ({
    id: String(r.id),
    nodeId: r.node_id,
    nodeName: r.node_name ?? null,
    level: (r.level ?? 'INFO') as LogLevel,
    line: r.log_line,
    source: r.source ?? null,
    loggedAt: r.logged_at ? new Date(r.logged_at).toISOString() : null,
    collectedAt: new Date(r.collected_at).toISOString(),
  }));

  return { logs, nextBefore };
}
