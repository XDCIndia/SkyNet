/**
 * XDC SkyNet — Predictive Stall Detection
 * Issue #478: "This node will stall within ~1 hour"
 *
 * Pure heuristic forecaster (v1, no ML) over the node_metrics time series
 * agents already report every ~30s. No DB access in this module — callers
 * (API route, background job) fetch samples and pass them in, which keeps
 * the forecaster unit-testable with synthetic time series.
 *
 * Method:
 *   1. Block-advance rate (blocks/min) over a short "recent" window vs a
 *      longer "baseline" window.
 *   2. Rate trend: the baseline window is split into sub-windows; a linear
 *      regression over the per-window rates gives the decay slope and an
 *      ETA for the rate reaching zero.
 *   3. Fleet context: a node is only flagged when the fleet median rate
 *      shows peers are still advancing — a network-wide lull is not a
 *      per-node pre-stall.
 *
 * Levels:
 *   watch     — rate decaying toward zero vs baseline while peers advance
 *   predicted — strong decay AND estimated stall ETA within the horizon
 */

export interface MetricSample {
  /** epoch milliseconds */
  collectedAt: number;
  blockHeight: number | null;
  peerCount?: number | null;
}

export type StallRiskLevel = 'none' | 'watch' | 'predicted';

export interface StallRiskOptions {
  /** evaluation time (epoch ms); defaults to Date.now() */
  now?: number;
  /** short window used for the current rate (default 15 min) */
  recentWindowMs?: number;
  /** long window used for the baseline rate + trend (default 120 min) */
  baselineWindowMs?: number;
  /** minimum samples (with block heights) required for any verdict */
  minSamples?: number;
  /** recent/baseline rate ratio below which a node is a "watch" */
  watchDecayRatio?: number;
  /** recent/baseline rate ratio required (with ETA) for "predicted" */
  predictedDecayRatio?: number;
  /** ETA horizon (minutes) for a "predicted" verdict */
  predictedEtaMinutes?: number;
  /** fleet median recent rate (blocks/min); null = no fleet context */
  fleetMedianRatePerMin?: number | null;
  /** fleet median at/above this rate counts as "peers advancing" */
  fleetAdvancingRatePerMin?: number;
  /** number of sub-windows used for the rate trend regression */
  trendWindows?: number;
}

export interface StallRiskAssessment {
  level: StallRiskLevel;
  /** estimated minutes until the block-advance rate hits zero; null when
   *  the rate is not decaying or data is insufficient */
  etaMinutes: number | null;
  /** 0..1 */
  confidence: number;
  /** machine-readable codes, e.g. 'block_rate_decay', 'stall_eta', 'peer_count_decay' */
  reasonCodes: string[];
  /** human-readable reason strings (safe for tooltips — numbers only) */
  reasons: string[];
  currentRatePerMin: number;
  baselineRatePerMin: number;
  /** signed change of the advance rate, blocks/min per hour (negative = decaying) */
  rateDecayPerHour: number;
  peersAdvancing: boolean;
  sampleCount: number;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/** Below this rate a node is effectively stalled (1 block per 20 min). */
export const STALL_FLOOR_RATE_PER_MIN = 0.05;

const DEFAULTS = {
  recentWindowMs: 15 * MINUTE_MS,
  baselineWindowMs: 120 * MINUTE_MS,
  minSamples: 4,
  watchDecayRatio: 0.5,
  predictedDecayRatio: 0.2,
  predictedEtaMinutes: 120,
  fleetAdvancingRatePerMin: 0.2,
  trendWindows: 4,
} as const;

// ─────────────────────────────────────────────────────────────
// Small numeric helpers
// ─────────────────────────────────────────────────────────────

/** Median of a numeric list; null for an empty list. */
export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1]! + sorted[mid]!) / 2
    : sorted[mid]!;
}

interface Point {
  x: number;
  y: number;
}

/** Least-squares slope + r² of (x, y) points; null when degenerate. */
function linearFit(points: Point[]): { slope: number; r2: number } | null {
  if (points.length < 2) return null;
  const n = points.length;
  const meanX = points.reduce((s, p) => s + p.x, 0) / n;
  const meanY = points.reduce((s, p) => s + p.y, 0) / n;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (const p of points) {
    const dx = p.x - meanX;
    const dy = p.y - meanY;
    sxx += dx * dx;
    sxy += dx * dy;
    syy += dy * dy;
  }
  if (sxx === 0) return null;
  const slope = sxy / sxx;
  const r2 = syy === 0 ? 1 : Math.min(1, Math.max(0, (sxy * sxy) / (sxx * syy)));
  return { slope, r2 };
}

/**
 * Block-advance rate (blocks/min) over samples inside [fromMs, toMs],
 * via a least-squares fit of blockHeight vs time. Returns null when the
 * window holds fewer than 2 usable samples or under 60s of span.
 */
export function blockAdvanceRatePerMin(
  samples: MetricSample[],
  fromMs: number,
  toMs: number
): number | null {
  const usable = samples
    .filter(s => s.blockHeight !== null && s.collectedAt >= fromMs && s.collectedAt <= toMs)
    .sort((a, b) => a.collectedAt - b.collectedAt);
  if (usable.length < 2) return null;
  const first = usable[0]!;
  const last = usable[usable.length - 1]!;
  const spanMs = last.collectedAt - first.collectedAt;
  if (spanMs < MINUTE_MS) return null;
  const fit = linearFit(
    usable.map(s => ({ x: s.collectedAt / MINUTE_MS, y: s.blockHeight as number }))
  );
  if (!fit) return null;
  // A block height can never decrease on a healthy chain; clamp re-orgs /
  // bad reports at zero rather than emitting a negative rate.
  return Math.max(0, fit.slope);
}

// ─────────────────────────────────────────────────────────────
// Main entry point
// ─────────────────────────────────────────────────────────────

export function assessStallRisk(
  rawSamples: MetricSample[],
  options: StallRiskOptions = {}
): StallRiskAssessment {
  const opts = { ...DEFAULTS, ...options };
  const now = opts.now ?? Date.now();

  const samples = rawSamples
    .filter(s => Number.isFinite(s.collectedAt) && s.blockHeight !== null)
    .sort((a, b) => a.collectedAt - b.collectedAt);

  const base: StallRiskAssessment = {
    level: 'none',
    etaMinutes: null,
    confidence: 0,
    reasonCodes: [],
    reasons: [],
    currentRatePerMin: 0,
    baselineRatePerMin: 0,
    rateDecayPerHour: 0,
    peersAdvancing: false,
    sampleCount: samples.length,
  };

  if (samples.length < opts.minSamples) {
    base.reasonCodes.push('insufficient_data');
    base.reasons.push(`only ${samples.length} samples with block heights available`);
    return base;
  }

  const recentFrom = now - opts.recentWindowMs;
  const baselineFrom = now - opts.baselineWindowMs;

  const currentRate = blockAdvanceRatePerMin(samples, recentFrom, now);
  const baselineRate = blockAdvanceRatePerMin(samples, baselineFrom, now);

  if (currentRate === null || baselineRate === null) {
    base.reasonCodes.push('insufficient_data');
    base.reasons.push('not enough recent samples to compute an advance rate');
    return base;
  }

  base.currentRatePerMin = round3(currentRate);
  base.baselineRatePerMin = round3(baselineRate);

  // ── Rate trend over baseline sub-windows → decay slope + ETA ──
  const windowMs = opts.baselineWindowMs / opts.trendWindows;
  const trendPoints: Point[] = [];
  for (let i = 0; i < opts.trendWindows; i++) {
    const from = baselineFrom + i * windowMs;
    const to = from + windowMs;
    const rate = blockAdvanceRatePerMin(samples, from, to);
    if (rate !== null) {
      trendPoints.push({ x: (from + to) / 2 / HOUR_MS, y: rate });
    }
  }
  const trend = linearFit(trendPoints);
  if (trend) {
    base.rateDecayPerHour = round3(trend.slope);
    if (trend.slope < 0 && currentRate > 0) {
      base.etaMinutes = Math.round((currentRate / -trend.slope) * 60);
    } else if (currentRate <= STALL_FLOOR_RATE_PER_MIN) {
      base.etaMinutes = 0;
    }
  } else if (currentRate <= STALL_FLOOR_RATE_PER_MIN) {
    base.etaMinutes = 0;
  }

  // ── Fleet context ──
  const fleetMedian = opts.fleetMedianRatePerMin ?? null;
  base.peersAdvancing =
    fleetMedian === null ? true /* no fleet context: don't suppress */ : fleetMedian >= opts.fleetAdvancingRatePerMin;

  // ── Decay ratio ──
  // baseline ~0 means the node was already crawling the whole window;
  // there is no "decay toward zero" to predict — the reactive stall
  // detector (alert-trigger-engine) owns that case.
  const decayRatio =
    baselineRate > STALL_FLOOR_RATE_PER_MIN
      ? currentRate / baselineRate
      : currentRate <= STALL_FLOOR_RATE_PER_MIN
        ? null // already stalled, not a prediction
        : 1;

  const decaying = decayRatio !== null && decayRatio < 1 && base.rateDecayPerHour < 0;

  // ── Peer-count decay (corroborating signal only) ──
  const peerSamples = samples.filter(s => s.peerCount !== null && s.peerCount !== undefined);
  let peerDecaying = false;
  if (peerSamples.length >= opts.minSamples) {
    const firstHalf = peerSamples.slice(0, Math.floor(peerSamples.length / 2));
    const secondHalf = peerSamples.slice(Math.floor(peerSamples.length / 2));
    const avg = (arr: MetricSample[]) =>
      arr.reduce((s, p) => s + (p.peerCount as number), 0) / arr.length;
    if (firstHalf.length > 0 && secondHalf.length > 0) {
      const a = avg(firstHalf);
      const b = avg(secondHalf);
      peerDecaying = a >= 3 && b <= a * 0.5;
    }
  }

  // ── Verdict ──
  if (decayRatio === null) {
    base.reasonCodes.push('already_stalled');
    base.reasons.push('advance rate has been at the stall floor for the whole window');
    return base;
  }

  if (!base.peersAdvancing) {
    base.reasonCodes.push('fleet_not_advancing');
    base.reasons.push('fleet median advance rate is low — treating as a network-wide lull, not a node pre-stall');
    return base;
  }

  if (!decaying) {
    return base; // healthy — level stays 'none'
  }

  base.reasonCodes.push('block_rate_decay');
  base.reasons.push(
    `block-advance rate ${round3(currentRate)}/min is ${Math.round(decayRatio * 100)}% of the 2h baseline ${round3(baselineRate)}/min`
  );

  if (base.etaMinutes !== null) {
    base.reasonCodes.push('stall_eta');
    base.reasons.push(
      base.etaMinutes === 0
        ? 'advance rate is at the stall floor'
        : `estimated stall in ~${base.etaMinutes} min at the current decay rate`
    );
  }

  if (peerDecaying) {
    base.reasonCodes.push('peer_count_decay');
    base.reasons.push('peer count fell by more than half over the window');
  }

  // Confidence: data density + trend consistency + corroboration.
  let confidence = 0.5;
  if (trend && trend.r2 >= 0.5) confidence += 0.2;
  if (trendPoints.length >= opts.trendWindows) confidence += 0.1;
  if (peerDecaying) confidence += 0.1;
  base.confidence = Math.min(0.95, round3(confidence));

  const strongDecay = decayRatio < opts.predictedDecayRatio;
  const etaWithinHorizon = base.etaMinutes !== null && base.etaMinutes <= opts.predictedEtaMinutes;

  if (strongDecay && etaWithinHorizon) {
    base.level = 'predicted';
  } else if (decayRatio < opts.watchDecayRatio) {
    base.level = 'watch';
  }

  if (base.level === 'none') {
    // Decaying but too mildly to flag — drop the reasons so callers don't
    // surface them for a healthy verdict.
    base.reasonCodes = [];
    base.reasons = [];
    base.confidence = 0;
  }

  return base;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
