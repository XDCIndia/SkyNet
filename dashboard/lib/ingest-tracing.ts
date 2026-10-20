/**
 * Issue #685 — Ingestion-pipeline latency tracing.
 *
 * Span-level tracing of the hot ethstats ingestion path (receive → parse →
 * validate → DB persist → WS broadcast) so "why is this metric late?" is
 * answerable from data instead of manual DB spelunking.
 *
 * The ethstats WS server (ethstats-server.ts) is a separate process from the
 * Next.js dashboard and the repo carries no OpenTelemetry dependency
 * (OTLP export in lib/otel.ts is opt-in), so this module implements a
 * dependency-free, OTel-shaped trace model: every ingested message becomes a
 * trace with child spans per pipeline stage. Completed traces are kept in a
 * bounded in-process ring buffer (stats + debugging) and sampled/slow/error
 * traces are persisted to skynet.ingest_traces (migration 190) where the
 * dashboard route (/api/v1/ingest/traces) and the /network/ingest page
 * render the waterfall.
 *
 * Knobs (ethstats-server process):
 *   INGEST_TRACE_SAMPLE_RATE — fraction of ordinary traces persisted
 *                              (default 0.02). Error and slow traces are
 *                              always persisted regardless of the rate.
 *   INGEST_TRACE_SLOW_MS     — duration at or above which a trace counts as
 *                              slow and is always persisted (default 250).
 */

import { randomBytes } from 'crypto';

// =============================================================================
// Types
// =============================================================================

/** Pipeline stages, in the order a message flows through them. */
export type IngestStage =
  | 'receive'
  | 'parse'
  | 'validate'
  | 'db_persist'
  | 'ws_broadcast';

export const INGEST_STAGES: IngestStage[] = [
  'receive',
  'parse',
  'validate',
  'db_persist',
  'ws_broadcast',
];

export interface IngestSpan {
  stage: IngestStage;
  /** ms offset from the trace start (mirrors OTel span start relative to root). */
  startOffsetMs: number;
  durationMs: number;
  ok: boolean;
  /** short human/machine note (e.g. rejection reason), capped on persist. */
  detail?: string;
}

export interface IngestTrace {
  traceId: string;
  event: string;
  nodeName: string;
  chainId?: number;
  /** wall-clock ms when the message was received. */
  startedAtMs: number;
  durationMs: number;
  ok: boolean;
  error?: string;
  spans: IngestSpan[];
}

// =============================================================================
// Configuration
// =============================================================================

export const DEFAULT_TRACE_SAMPLE_RATE = 0.02;
export const DEFAULT_TRACE_SLOW_MS = 250;

/** Hard bound on the in-process ring buffer of recent traces. */
export const TRACE_BUFFER_CAP = 500;

export function traceSampleRate(env: NodeJS.ProcessEnv = process.env): number {
  const raw = parseFloat(env.INGEST_TRACE_SAMPLE_RATE ?? '');
  if (!Number.isFinite(raw) || raw < 0 || raw > 1) return DEFAULT_TRACE_SAMPLE_RATE;
  return raw;
}

export function traceSlowMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = parseInt(env.INGEST_TRACE_SLOW_MS ?? '', 10);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_TRACE_SLOW_MS;
  return raw;
}

// =============================================================================
// Trace recorder
// =============================================================================

export interface TraceRecorder {
  readonly traceId: string;
  readonly startedAtMs: number;
  /** mutable until finish() — set once the envelope is parsed. */
  event: string;
  nodeName: string;
  chainId?: number;
  /** Record a span with explicit timing (offsets relative to trace start). */
  addSpan(stage: IngestStage, startOffsetMs: number, durationMs: number, ok?: boolean, detail?: string): void;
  /** Time a synchronous stage. */
  span<T>(stage: IngestStage, fn: () => T): T;
  /** Time an asynchronous stage. */
  asyncSpan<T>(stage: IngestStage, fn: () => Promise<T>): Promise<T>;
  /** Close the trace and return the immutable record. */
  finish(ok?: boolean, error?: string): IngestTrace;
}

export interface StartTraceOptions {
  chainId?: number;
  /** injectable clock (ms) — tests pass a manual clock for determinism */
  now?: () => number;
  /** injectable id generator — tests pass a fixed value */
  traceId?: string;
}

/**
 * Open a trace for one ingested ethstats message. The 'receive' stage is the
 * trace root itself: span offsets are relative to startedAtMs, and the
 * end-to-end duration recorded at finish() IS the receive→broadcast latency.
 */
export function startIngestTrace(
  event: string,
  nodeName: string,
  opts: StartTraceOptions = {}
): TraceRecorder {
  const now = opts.now ?? Date.now;
  const startedAtMs = now();
  const spans: IngestSpan[] = [];
  let finished = false;

  const recorder: TraceRecorder = {
    traceId: opts.traceId ?? randomBytes(16).toString('hex'),
    startedAtMs,
    event,
    nodeName,
    chainId: opts.chainId,

    addSpan(stage, startOffsetMs, durationMs, ok = true, detail) {
      if (finished) return;
      spans.push({
        stage,
        startOffsetMs: Math.max(0, Math.round(startOffsetMs)),
        durationMs: Math.max(0, Math.round(durationMs)),
        ok,
        ...(detail ? { detail: detail.slice(0, 200) } : {}),
      });
    },

    span<T>(stage: IngestStage, fn: () => T): T {
      const start = now();
      try {
        const result = fn();
        recorder.addSpan(stage, start - startedAtMs, now() - start, true);
        return result;
      } catch (err) {
        recorder.addSpan(
          stage,
          start - startedAtMs,
          now() - start,
          false,
          err instanceof Error ? err.message : String(err)
        );
        throw err;
      }
    },

    async asyncSpan<T>(stage: IngestStage, fn: () => Promise<T>): Promise<T> {
      const start = now();
      try {
        const result = await fn();
        recorder.addSpan(stage, start - startedAtMs, now() - start, true);
        return result;
      } catch (err) {
        recorder.addSpan(
          stage,
          start - startedAtMs,
          now() - start,
          false,
          err instanceof Error ? err.message : String(err)
        );
        throw err;
      }
    },

    finish(ok = true, error?: string): IngestTrace {
      finished = true;
      return {
        traceId: recorder.traceId,
        event: recorder.event,
        nodeName: recorder.nodeName,
        chainId: recorder.chainId,
        startedAtMs,
        durationMs: Math.max(0, Math.round(now() - startedAtMs)),
        ok,
        ...(error ? { error: error.slice(0, 300) } : {}),
        spans: [...spans].sort((a, b) => a.startOffsetMs - b.startOffsetMs),
      };
    },
  };

  return recorder;
}

// =============================================================================
// Sampling
// =============================================================================

/**
 * Decide whether a completed trace is worth persisting. Error traces and
 * slow traces (>= slowMs) are always kept; ordinary traces are sampled at
 * `rate` so the table stays small on a busy fleet. `random` is injectable
 * for deterministic tests.
 */
export function shouldPersistTrace(
  trace: Pick<IngestTrace, 'ok' | 'durationMs'>,
  opts: { rate?: number; slowMs?: number; random?: () => number } = {}
): boolean {
  if (!trace.ok) return true;
  const slowMs = opts.slowMs ?? traceSlowMs();
  if (trace.durationMs >= slowMs) return true;
  const rate = opts.rate ?? traceSampleRate();
  const random = opts.random ?? Math.random;
  return random() < rate;
}

// =============================================================================
// In-process ring buffer (recent traces + latency stats)
// =============================================================================

const recentTraces: IngestTrace[] = [];

/** Remember a completed trace in the bounded ring buffer. */
export function recordCompletedTrace(trace: IngestTrace): void {
  recentTraces.push(trace);
  if (recentTraces.length > TRACE_BUFFER_CAP) {
    recentTraces.splice(0, recentTraces.length - TRACE_BUFFER_CAP);
  }
}

/** Newest-first view of the in-process ring buffer. */
export function getRecentTraces(limit = 50): IngestTrace[] {
  const n = Math.max(0, Math.min(limit, recentTraces.length));
  return recentTraces.slice(-n).reverse();
}

/** Test helper — empty the ring buffer. */
export function clearRecentTraces(): void {
  recentTraces.length = 0;
}

// =============================================================================
// Latency statistics
// =============================================================================

/** Nearest-rank percentile of a sorted-ascending list; null when empty. */
export function percentile(sortedAsc: number[], p: number): number | null {
  if (sortedAsc.length === 0) return null;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1)
  );
  return sortedAsc[idx] ?? null;
}

export interface StageLatencyStats {
  stage: IngestStage | 'total';
  count: number;
  avgMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
}

/**
 * Per-stage latency summary over a set of traces (plus a synthetic 'total'
 * row for end-to-end duration). Used by the API to answer "which stage is
 * slow?" without fetching every span.
 */
export function summarizeStageLatencies(traces: IngestTrace[]): StageLatencyStats[] {
  const byStage = new Map<string, number[]>();
  for (const trace of traces) {
    for (const span of trace.spans) {
      const list = byStage.get(span.stage) ?? [];
      list.push(span.durationMs);
      byStage.set(span.stage, list);
    }
    const totals = byStage.get('total') ?? [];
    totals.push(trace.durationMs);
    byStage.set('total', totals);
  }

  const rows: StageLatencyStats[] = [];
  for (const [stage, durations] of byStage) {
    const sorted = [...durations].sort((a, b) => a - b);
    const sum = durations.reduce((acc, d) => acc + d, 0);
    rows.push({
      stage: stage as StageLatencyStats['stage'],
      count: durations.length,
      avgMs: durations.length > 0 ? Math.round((sum / durations.length) * 100) / 100 : null,
      p50Ms: percentile(sorted, 50),
      p95Ms: percentile(sorted, 95),
      p99Ms: percentile(sorted, 99),
      maxMs: sorted.length > 0 ? sorted[sorted.length - 1] ?? null : null,
    });
  }
  const order = (s: string) => {
    const i = INGEST_STAGES.indexOf(s as IngestStage);
    return i === -1 ? INGEST_STAGES.length : i;
  };
  return rows.sort((a, b) => order(a.stage) - order(b.stage));
}

// =============================================================================
// Persistence (skynet.ingest_traces, migration 190)
// =============================================================================

type QueryFn = (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;

function isMissingRelation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    ((error as { code?: string }).code === '42P01' ||
      String((error as { message?: string }).message ?? '').includes('does not exist'))
  );
}

/**
 * Persist one completed trace. Returns false (without throwing) when
 * migration 190 has not been applied yet — tracing must never break ingest.
 */
export async function persistIngestTrace(
  queryFn: QueryFn,
  trace: IngestTrace
): Promise<boolean> {
  try {
    await queryFn(
      `INSERT INTO skynet.ingest_traces
         (trace_id, event, node_name, chain_id, started_at, duration_ms, ok, error, spans)
       VALUES ($1, $2, $3, $4, to_timestamp($5), $6, $7, $8, $9)`,
      [
        trace.traceId,
        trace.event.slice(0, 40),
        trace.nodeName ? trace.nodeName.slice(0, 200) : null,
        trace.chainId ?? null,
        trace.startedAtMs / 1000,
        trace.durationMs,
        trace.ok,
        trace.error ?? null,
        JSON.stringify(trace.spans),
      ]
    );
    return true;
  } catch (error) {
    if (isMissingRelation(error)) return false;
    throw error;
  }
}
