/**
 * XDC SkyNet — Sync rate + ETA (Issue #80)
 *
 * Computes `syncInfo.blocksPerSec` and `syncInfo.etaSeconds` for the node
 * detail page's TxPool panel. Reuses the block-advance-rate machinery from
 * `lib/stall-predictor.ts` (Issue #478) rather than reimplementing a second
 * two-point-difference calculation — same linear-fit-over-a-bounded-window
 * approach, just read as blocks/sec instead of blocks/min and paired with
 * an ETA derived from the node/network height gap.
 *
 * No DB access here — the API route fetches recent `node_metrics` samples
 * and passes them in, keeping this module pure and unit-testable.
 */

import {
  blockAdvanceRatePerMin,
  STALL_FLOOR_RATE_PER_MIN,
  type MetricSample,
} from './stall-predictor';

export type { MetricSample };

const SECONDS_PER_MINUTE = 60;
const MINUTE_MS = 60_000;

/** Lookback window for the smoothed rate. Bounded so the caller's DB query
 *  (and the linear fit here) never has to look past a few minutes of history —
 *  this table holds ~3.5M rows and is on the node detail page's hot path. */
export const DEFAULT_RATE_WINDOW_MS = 15 * MINUTE_MS;

/** Below this rate the node is effectively stalled, not "slow" — the floor
 *  is shared with the stall predictor so the two features agree on what
 *  "still advancing" means. An ETA is not shown once the rate falls this low,
 *  since dividing by a near-zero rate produces an absurd (e.g. 40-year) ETA. */
const STALL_FLOOR_RATE_PER_SEC = STALL_FLOOR_RATE_PER_MIN / SECONDS_PER_MINUTE;

/** Above this an ETA is not actionable — treat it as unknown rather than
 *  showing a number nobody can use ("42 days" territory and beyond). */
export const MAX_ETA_SECONDS = 30 * 24 * 3600; // 30 days

export interface SyncRateOptions {
  /** evaluation time (epoch ms); defaults to Date.now() */
  now?: number;
  /** lookback window for the smoothed rate (default 15 min) */
  windowMs?: number;
}

export interface SyncRateResult {
  /** smoothed recent blocks/sec; null when there isn't enough history yet
   *  (never 0 for "unknown" — 0 is a real, computed stalled rate) */
  blocksPerSec: number | null;
  /** seconds until nodeHeight reaches networkHeight at the current rate;
   *  null when the rate is zero/negative/stalled, the node is already
   *  synced, heights are invalid, or the resulting ETA is not actionable.
   *  Never Infinity and never negative. */
  etaSeconds: number | null;
}

/**
 * Smoothed blocks/sec over a bounded recent window, via a least-squares fit
 * of block height vs time (delegates to `blockAdvanceRatePerMin`). Returns
 * null — not 0 — when the window holds fewer than 2 usable samples or under
 * 60s of span, so callers can distinguish "unknown" from "genuinely zero".
 */
export function computeBlocksPerSec(
  samples: MetricSample[],
  options: SyncRateOptions = {}
): number | null {
  const now = options.now ?? Date.now();
  const windowMs = options.windowMs ?? DEFAULT_RATE_WINDOW_MS;
  const ratePerMin = blockAdvanceRatePerMin(samples, now - windowMs, now);
  if (ratePerMin === null) return null;
  return round4(ratePerMin / SECONDS_PER_MINUTE);
}

/**
 * ETA in seconds to close the gap between `nodeHeight` and `networkHeight`
 * at `blocksPerSec`. Guards every way this can go wrong: null/zero/negative
 * rate, already-synced or backwards heights, non-finite results, and
 * technically-positive-but-useless ETAs (rate too close to the stall floor).
 */
export function computeEtaSeconds(
  blocksPerSec: number | null,
  nodeHeight: number,
  networkHeight: number
): number | null {
  if (blocksPerSec === null) return null;
  if (!Number.isFinite(blocksPerSec) || blocksPerSec <= 0) return null;
  if (blocksPerSec <= STALL_FLOOR_RATE_PER_SEC) return null;

  if (!Number.isFinite(nodeHeight) || !Number.isFinite(networkHeight)) return null;
  const remaining = networkHeight - nodeHeight;
  if (remaining <= 0) return null; // already synced (or bad/negative heights)

  const eta = remaining / blocksPerSec;
  if (!Number.isFinite(eta) || eta < 0 || eta > MAX_ETA_SECONDS) return null;
  return Math.round(eta);
}

/** Convenience wrapper computing both fields together for the API route. */
export function computeSyncRate(
  samples: MetricSample[],
  nodeHeight: number,
  networkHeight: number,
  options: SyncRateOptions = {}
): SyncRateResult {
  const blocksPerSec = computeBlocksPerSec(samples, options);
  const etaSeconds = computeEtaSeconds(blocksPerSec, nodeHeight, networkHeight);
  return { blocksPerSec, etaSeconds };
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}
