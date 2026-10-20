/**
 * Node clock-skew helpers (#1149). Pure; no I/O.
 *
 * Offset = node clock minus server receive time, in ms (positive = node ahead).
 * Two sources, in order of preference:
 *   1. `clock_offset_ms` the agent measured itself (e.g. chrony / round trip);
 *   2. the heartbeat's own node-reported `timestamp` against the server receive
 *      time. Network latency and the agent's 1 s timestamp resolution add up to
 *      ~1-2 s of error, and spooled (replayed) heartbeats carry old timestamps,
 *      so the alert uses the MEDIAN over a window and needs several samples.
 *
 * An unmeasurable offset is `null`, never 0: missing data is not "in sync".
 */

export const DEFAULT_CLOCK_SKEW_THRESHOLD_MS = 2000;
/** Offsets beyond +-1 day are rejected as garbage, not stored. */
export const MAX_CLOCK_OFFSET_MS = 86_400_000;
/** Minimum samples in the window before the alert may fire. */
export const MIN_CLOCK_SKEW_SAMPLES = 3;

function inRange(n: number): boolean {
  return Number.isFinite(n) && Math.abs(n) <= MAX_CLOCK_OFFSET_MS;
}

/**
 * Without `sent_at` the heartbeat `timestamp` (1 s resolution) is the only
 * clock reading, and a spooled replay looks identical to a slow clock. Such
 * offsets are only trusted inside this bound, and only when newer than the last
 * timestamp seen for the node.
 */
export const LEGACY_TIMESTAMP_BOUND_MS = 60_000;

const parseMs = (v: unknown): number | null => {
  if (typeof v !== 'string' || v.trim() === '') return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
};

/**
 * Offset in ms to store with a heartbeat, or null when it cannot be measured.
 * Order: replay flag (never a sample) > agent-measured offset > `sent_at` >
 * bounded, newest-only `timestamp`.
 */
export function computeClockOffsetMs(
  input: { clockOffsetMs?: unknown; sentAt?: unknown; reportedAt?: unknown; replay?: unknown; lastReportedMs?: number | null },
  receivedAtMs: number
): number | null {
  if (input.replay === true) return null;

  const explicit = input.clockOffsetMs;
  if (typeof explicit === 'number' && inRange(explicit)) return Math.round(explicit);

  const sent = parseMs(input.sentAt);
  if (sent != null && inRange(sent - receivedAtMs)) return Math.round(sent - receivedAtMs);

  const ts = parseMs(input.reportedAt);
  if (ts == null) return null;
  const off = ts - receivedAtMs;
  if (Math.abs(off) > LEGACY_TIMESTAMP_BOUND_MS) return null;
  if (input.lastReportedMs != null && ts < input.lastReportedMs) return null;
  return Math.round(off);
}

export interface ClockSkewRow {
  nodeId: string;
  nodeName: string;
  /** Median offset (ms) over the window. */
  medianMs: number;
  samples: number;
}

export interface ClockSkewBreach {
  nodeId: string;
  nodeName: string;
  value: number;
  message: string;
}

/** Nodes whose |median offset| exceeds the threshold, with enough samples. */
export function evaluateClockSkew(
  rows: ClockSkewRow[],
  thresholdMs: number,
  minSamples = MIN_CLOCK_SKEW_SAMPLES
): ClockSkewBreach[] {
  const limit = thresholdMs > 0 ? thresholdMs : DEFAULT_CLOCK_SKEW_THRESHOLD_MS;
  const out: ClockSkewBreach[] = [];
  for (const r of rows) {
    if (r.samples < minSamples || !Number.isFinite(r.medianMs)) continue;
    const abs = Math.abs(r.medianMs);
    if (abs <= limit) continue;
    out.push({
      nodeId: r.nodeId,
      nodeName: r.nodeName,
      value: abs,
      message:
        `Clock offset ${r.medianMs > 0 ? '+' : '-'}${abs} ms (${r.medianMs > 0 ? 'ahead of' : 'behind'} the monitor, ` +
        `median of ${r.samples} samples, threshold ${limit} ms). XDPoS v2 round timers need synchronised clocks.`,
    });
  }
  return out;
}
