/**
 * Issue #692: Errors inbox with fingerprinted grouping + dashboard RUM.
 *
 * Error events arrive via POST /api/v1/errors (browser ErrorReporter beacon,
 * or any authed agent). Each event is reduced to a stable fingerprint —
 * SHA-256 over (level, normalized message, top app stack frame, page path) —
 * so identical errors group into one skynet.error_groups row regardless of
 * timestamps, ids, block heights or addresses embedded in the message
 * (migration 184). Groups carry open/resolved/ignored status; a new event on
 * a resolved group re-opens it (regression), ignored groups stay ignored.
 *
 * RUM: the web-vitals beacons the dashboard client already ships to
 * POST /api/v1/rum (#141, previously log-only) are persisted to
 * skynet.rum_events and aggregated here into per-page percentiles for the
 * /errors dashboard panel.
 *
 * Degradation contract (same as lib/frontend-integrity.ts): when migration
 * 184 has not been applied, reads return empty results and writes are
 * swallowed — the inbox must never take the API down.
 */

import crypto from 'node:crypto';
import type { QueryResult, QueryResultRow } from 'pg';
import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { buildPage } from '@/lib/pagination';

// ─────────────────────────────────────────────────────────────
// Types + limits
// ─────────────────────────────────────────────────────────────

export type ErrorLevel = 'fatal' | 'error' | 'warning' | 'info';
export type ErrorGroupStatus = 'open' | 'resolved' | 'ignored';
export type RumMetricName = 'CLS' | 'FCP' | 'FID' | 'INP' | 'LCP' | 'TTFB';
export type RumRating = 'good' | 'needs-improvement' | 'poor';

export const ERROR_LEVELS: readonly ErrorLevel[] = ['fatal', 'error', 'warning', 'info'];
export const RUM_METRICS: readonly RumMetricName[] = ['CLS', 'FCP', 'FID', 'INP', 'LCP', 'TTFB'];

/** Payload caps — mirrors the zod bounds in the ingest routes. */
export const MAX_MESSAGE_CHARS = 2000;
export const MAX_STACK_CHARS = 10_000;
export const MAX_URL_CHARS = 2048;
export const MAX_EVENTS_PER_BATCH = 25;
/** Events returned by the group-detail endpoint. */
export const MAX_EVENTS_PER_GROUP = 50;
/** Inbox page size cap. */
export const MAX_GROUPS_PER_PAGE = 100;

export interface ErrorEventInput {
  message: string;
  stack?: string | null;
  url?: string | null;
  level?: ErrorLevel;
  source?: string;
  release?: string | null;
  environment?: string | null;
  context?: Record<string, unknown>;
  occurred_at?: string | null;
}

export interface ErrorGroupRow {
  id: number;
  fingerprint: string;
  title: string;
  message: string;
  culprit: string | null;
  level: ErrorLevel;
  source: string;
  status: ErrorGroupStatus;
  event_count: number;
  first_seen_at: string;
  last_seen_at: string;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
}

export const ERROR_GROUP_COLUMNS =
  'id, fingerprint, title, message, culprit, level, source, status, event_count, ' +
  'first_seen_at, last_seen_at, resolved_at, created_at, updated_at';

export interface RumEventInput {
  metric: RumMetricName;
  value: number;
  page: string;
  rating?: RumRating | null;
  navigation_type?: string | null;
  metric_id?: string | null;
  session_id?: string | null;
  user_agent?: string | null;
}

export interface RumAggregate {
  page: string;
  metric: RumMetricName;
  samples: number;
  p50: number;
  p75: number;
  p95: number;
  good: number;
  needs_improvement: number;
  poor: number;
}

type QueryFn = <T extends QueryResultRow = any>(
  text: string,
  params?: any[]
) => Promise<QueryResult<T>>;

/** True when the error is Postgres' "relation does not exist" (migration 184 pending). */
export function isTableMissingError(err: any): boolean {
  return err?.code === '42P01' || Boolean(err?.message?.includes('does not exist'));
}

// ─────────────────────────────────────────────────────────────
// Fingerprinting (exported for tests)
// ─────────────────────────────────────────────────────────────

/**
 * Normalize an error message for grouping: strip the volatile bits —
 * quoted strings, hex strings/addresses, UUIDs, long numbers and plain
 * integers — so "timeout after 5021ms" and "timeout after 7310ms" land in
 * the same group.
 */
export function normalizeErrorMessage(message: string): string {
  return message
    .slice(0, MAX_MESSAGE_CHARS)
    .replace(/'[^']*'|"[^"]*"|`[^`]*`/g, '?')
    .replace(/0x[0-9a-fA-F]{8,}/g, '#HEX#')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '?')
    .replace(/\d+/g, 'N')
    .replace(/#HEX#/g, '0x?')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * First stack frame that looks like application code (skip node_modules and
 * node internals). Returned as `file:line` with any webpack/vite prefix and
 * query string stripped. Null when no usable frame exists.
 */
export function firstAppFrame(stack: string | null | undefined): string | null {
  if (!stack) return null;
  for (const line of stack.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('Error')) continue;
    if (trimmed.includes('node_modules') || trimmed.includes('(node:')) continue;
    const match = trimmed.match(/(\S+?):(\d+)(?::\d+)?\)?$/);
    if (!match || !match[1] || !match[2]) continue;
    const file = match[1]
      .replace(/^webpack:\/\/[^/]*\//, '')
      .replace(/[?#].*$/, '')
      .replace(/^\(?https?:\/\/[^/]+/, '');
    if (!file) continue;
    return `${file}:${match[2]}`.slice(0, 500);
  }
  return null;
}

/** Path portion of a URL for fingerprinting; raw string when unparseable. */
export function urlToPath(url: string | null | undefined): string {
  if (!url) return '';
  try {
    return new URL(url).pathname || '/';
  } catch {
    return (url.split(/[?#]/)[0] ?? '').slice(0, 500);
  }
}

/**
 * Stable 40-hex-char fingerprint for an error event. The same error hitting
 * the same page produces the same fingerprint across reloads and users.
 */
export function computeFingerprint(input: {
  level?: string;
  message: string;
  stack?: string | null;
  url?: string | null;
}): string {
  const parts = [
    input.level ?? 'error',
    normalizeErrorMessage(input.message),
    firstAppFrame(input.stack) ?? '',
    urlToPath(input.url),
  ];
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 40);
}

/** First line of a message, capped — the inbox row title. */
export function titleFromMessage(message: string): string {
  return (message.split('\n')[0] ?? '').slice(0, 300) || '(no message)';
}

// ─────────────────────────────────────────────────────────────
// Error ingest + inbox queries
// ─────────────────────────────────────────────────────────────

/**
 * Persist one error event and roll it up into its fingerprint group.
 * Returns the group id, or null when the tables are missing.
 *
 * Group upsert semantics: first_seen_at is kept from the earliest event;
 * message/culprit track the latest sample; a resolved group re-opens on a
 * new event (regression), ignored stays ignored.
 */
export async function ingestErrorEvent(
  input: ErrorEventInput,
  queryFn: QueryFn = query
): Promise<number | null> {
  const level: ErrorLevel = ERROR_LEVELS.includes(input.level as ErrorLevel)
    ? (input.level as ErrorLevel)
    : 'error';
  const message = input.message.slice(0, MAX_MESSAGE_CHARS);
  const stack = input.stack ? input.stack.slice(0, MAX_STACK_CHARS) : null;
  const url = input.url ? input.url.slice(0, MAX_URL_CHARS) : null;
  const fingerprint = computeFingerprint({ level, message, stack, url });
  const culprit = firstAppFrame(stack);
  const source = (input.source ?? 'dashboard-rum').slice(0, 64);
  const occurredAt = input.occurred_at ? new Date(input.occurred_at) : new Date();
  const safeOccurredAt = Number.isNaN(occurredAt.getTime()) ? new Date() : occurredAt;

  try {
    const groupRes = await queryFn<{ id: number }>(
      `INSERT INTO skynet.error_groups
         (fingerprint, title, message, culprit, level, source, event_count,
          first_seen_at, last_seen_at)
       VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $7)
       ON CONFLICT (fingerprint) DO UPDATE SET
         message       = EXCLUDED.message,
         culprit       = COALESCE(EXCLUDED.culprit, skynet.error_groups.culprit),
         level         = EXCLUDED.level,
         event_count   = skynet.error_groups.event_count + 1,
         last_seen_at  = EXCLUDED.last_seen_at,
         -- regression: a new event on a resolved group re-opens it
         status        = CASE WHEN skynet.error_groups.status = 'resolved'
                              THEN 'open' ELSE skynet.error_groups.status END,
         resolved_at   = CASE WHEN skynet.error_groups.status = 'resolved'
                              THEN NULL ELSE skynet.error_groups.resolved_at END,
         updated_at    = NOW()
       RETURNING id`,
      [fingerprint, titleFromMessage(message), message, culprit, level, source, safeOccurredAt]
    );
    const groupId = groupRes.rows[0]?.id;
    if (!groupId) return null;

    await queryFn(
      `INSERT INTO skynet.error_events
         (group_id, fingerprint, level, message, stack, url, release, environment, context, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        groupId,
        fingerprint,
        level,
        message,
        stack,
        url,
        input.release ?? null,
        input.environment ?? null,
        JSON.stringify(input.context ?? {}),
        safeOccurredAt,
      ]
    );
    return groupId;
  } catch (err: any) {
    if (isTableMissingError(err)) {
      logger.warn('[ErrorInbox] error tables missing (migration 184 not applied) — event dropped');
      return null;
    }
    throw err;
  }
}

export interface ListGroupsOptions {
  status?: ErrorGroupStatus | 'all';
  level?: ErrorLevel;
  limit?: number;
  offset?: number;
  /** Decoded keyset cursor (last_seen_at::text, id) — wins over offset (#1151). */
  after?: { sortKey: string; id: string | number };
}

/** Inbox listing, most recently seen first. Empty when tables are missing. */
export async function listErrorGroups(
  options: ListGroupsOptions = {},
  queryFn: QueryFn = query
): Promise<{ groups: ErrorGroupRow[]; total: number; tableMissing: boolean; nextCursor: string | null }> {
  const status = options.status ?? 'open';
  const limit = Math.min(Math.max(1, options.limit ?? 50), MAX_GROUPS_PER_PAGE);
  const offset = Math.max(0, options.offset ?? 0);

  const conditions: string[] = [];
  const params: unknown[] = [];
  if (status !== 'all') {
    params.push(status);
    conditions.push(`status = $${params.length}`);
  }
  if (options.level) {
    params.push(options.level);
    conditions.push(`level = $${params.length}`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const countWhere = where;
  let pageWhere = where;
  const pageParams = [...params];
  if (options.after) {
    pageParams.push(options.after.sortKey, options.after.id);
    const kp = `($${pageParams.length - 1}::timestamptz, $${pageParams.length}::bigint)`;
    pageWhere += `${where ? ' AND' : 'WHERE'} (last_seen_at, id) < ${kp}`;
  }

  try {
    const [rows, count] = await Promise.all([
      queryFn<ErrorGroupRow & { cursor_key: string }>(
        `SELECT ${ERROR_GROUP_COLUMNS}, last_seen_at::text AS cursor_key
           FROM skynet.error_groups ${pageWhere}
          ORDER BY last_seen_at DESC, id DESC
          LIMIT $${pageParams.length + 1} OFFSET $${pageParams.length + 2}`,
        [...pageParams, limit + 1, options.after ? 0 : offset]
      ),
      queryFn<{ total: string }>(
        `SELECT COUNT(*)::text AS total FROM skynet.error_groups ${countWhere}`,
        params
      ),
    ]);
    const page = buildPage(rows.rows, limit, (r) => ({ sortKey: r.cursor_key, id: r.id }));
    const groups = page.items.map(({ cursor_key: _k, ...g }) => g as ErrorGroupRow);
    return { groups, total: parseInt(count.rows[0]?.total ?? '0', 10), tableMissing: false, nextCursor: page.nextCursor };
  } catch (err: any) {
    if (isTableMissingError(err)) return { groups: [], total: 0, tableMissing: true, nextCursor: null };
    throw err;
  }
}

/** One group plus its newest events. Null group when unknown/missing. */
export async function getErrorGroupDetail(
  fingerprint: string,
  queryFn: QueryFn = query
): Promise<{ group: ErrorGroupRow | null; events: any[]; tableMissing: boolean }> {
  try {
    const groupRes = await queryFn<ErrorGroupRow>(
      `SELECT ${ERROR_GROUP_COLUMNS} FROM skynet.error_groups WHERE fingerprint = $1`,
      [fingerprint]
    );
    const group = groupRes.rows[0] ?? null;
    if (!group) return { group: null, events: [], tableMissing: false };

    const eventsRes = await queryFn(
      `SELECT id, level, message, stack, url, release, environment, context, occurred_at
         FROM skynet.error_events
        WHERE group_id = $1
        ORDER BY occurred_at DESC
        LIMIT $2`,
      [group.id, MAX_EVENTS_PER_GROUP]
    );
    return { group, events: eventsRes.rows, tableMissing: false };
  } catch (err: any) {
    if (isTableMissingError(err)) return { group: null, events: [], tableMissing: true };
    throw err;
  }
}

/** Set a group's triage status. Returns the updated row or null. */
export async function setErrorGroupStatus(
  fingerprint: string,
  status: ErrorGroupStatus,
  queryFn: QueryFn = query
): Promise<ErrorGroupRow | null> {
  const res = await queryFn<ErrorGroupRow>(
    `UPDATE skynet.error_groups
        SET status = $2,
            resolved_at = CASE WHEN $2 = 'resolved' THEN NOW() ELSE NULL END,
            updated_at = NOW()
      WHERE fingerprint = $1
      RETURNING ${ERROR_GROUP_COLUMNS}`,
    [fingerprint, status]
  );
  return res.rows[0] ?? null;
}

// ─────────────────────────────────────────────────────────────
// RUM ingest + aggregation
// ─────────────────────────────────────────────────────────────

/** Persist one web-vitals beacon. Best-effort: returns false when tables are missing. */
export async function ingestRumEvent(
  input: RumEventInput,
  queryFn: QueryFn = query
): Promise<boolean> {
  if (!RUM_METRICS.includes(input.metric) || !Number.isFinite(input.value)) return false;
  try {
    await queryFn(
      `INSERT INTO skynet.rum_events
         (page, metric, value, rating, navigation_type, metric_id, session_id, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        (input.page || '/').slice(0, 500),
        input.metric,
        input.value,
        input.rating ?? null,
        input.navigation_type ?? null,
        input.metric_id ?? null,
        input.session_id ?? null,
        input.user_agent ? input.user_agent.slice(0, 500) : null,
      ]
    );
    return true;
  } catch (err: any) {
    if (isTableMissingError(err)) return false;
    throw err;
  }
}

/** Nearest-rank percentile of an ascending-sorted array; 0 for empty input. */
export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))] ?? 0;
}

/**
 * Aggregate RUM events into per-page, per-metric percentiles over the last
 * `hours` hours. Bucketing happens in JS so the query stays a plain scan.
 */
export async function summarizeRum(
  hours = 24,
  queryFn: QueryFn = query
): Promise<{ aggregates: RumAggregate[]; tableMissing: boolean }> {
  const safeHours = Math.min(Math.max(1, hours), 24 * 30);
  try {
    const res = await queryFn<{
      page: string;
      metric: RumMetricName;
      value: number;
      rating: RumRating | null;
    }>(
      `SELECT page, metric, value, rating
         FROM skynet.rum_events
        WHERE occurred_at >= NOW() - ($1 || ' hours')::interval`,
      [String(safeHours)]
    );

    const buckets = new Map<string, { page: string; metric: RumMetricName; values: number[]; good: number; ni: number; poor: number }>();
    for (const row of res.rows) {
      const key = `${row.page}${row.metric}`;
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { page: row.page, metric: row.metric, values: [], good: 0, ni: 0, poor: 0 };
        buckets.set(key, bucket);
      }
      bucket.values.push(row.value);
      if (row.rating === 'good') bucket.good++;
      else if (row.rating === 'needs-improvement') bucket.ni++;
      else if (row.rating === 'poor') bucket.poor++;
    }

    const aggregates: RumAggregate[] = [...buckets.values()].map((b) => {
      const sorted = [...b.values].sort((a, b2) => a - b2);
      const round = (v: number) => Math.round(v * 1000) / 1000;
      return {
        page: b.page,
        metric: b.metric,
        samples: sorted.length,
        p50: round(percentile(sorted, 50)),
        p75: round(percentile(sorted, 75)),
        p95: round(percentile(sorted, 95)),
        good: b.good,
        needs_improvement: b.ni,
        poor: b.poor,
      };
    });
    aggregates.sort((a, b) => a.page.localeCompare(b.page) || a.metric.localeCompare(b.metric));
    return { aggregates, tableMissing: false };
  } catch (err: any) {
    if (isTableMissingError(err)) return { aggregates: [], tableMissing: true };
    throw err;
  }
}
