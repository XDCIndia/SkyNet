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

/** Offset in ms to store with a heartbeat, or null when it cannot be measured. */
export function computeClockOffsetMs(
  input: { clockOffsetMs?: unknown; reportedAt?: unknown },
  receivedAtMs: number
): number | null {
  const explicit = input.clockOffsetMs;
  if (typeof explicit === 'number' && inRange(explicit)) return Math.round(explicit);

  const ts = input.reportedAt;
  if (typeof ts === 'string' && ts.trim() !== '') {
    const ms = Date.parse(ts);
    if (Number.isFinite(ms) && inRange(ms - receivedAtMs)) return Math.round(ms - receivedAtMs);
  }
  return null;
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
