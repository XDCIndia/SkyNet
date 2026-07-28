/**
 * XDC SkyNet — Disk-Full ETA Forecaster
 * Issue #426 (re-scoped per ADR-004): "disk-full ETA first, extend
 * stall-predictor pattern".
 *
 * Pure heuristic forecaster (no ML) over the disk_percent time series
 * agents already report every ~30s, following the same shape as
 * lib/stall-predictor.ts (#478): a linear fit over a bounded recent window,
 * a zero-crossing (here: hits-100%) ETA, and an honest "no verdict" path
 * when the data does not support one.
 *
 * ADR-004 explicitly ruled out training a model: 90 days of history do not
 * exist in this environment (raw retention is ~40h before rows roll into
 * skynet.node_metrics_hourly per lib/metric-retention.ts), and disk
 * exhaustion is close enough to linear over the hours that matter that a
 * transparent projection is both sufficient and more trustworthy than a
 * model fit on a data window two orders of magnitude short of what the
 * original acceptance criteria assumed.
 *
 * No DB access in this module — callers (API route, background job) fetch
 * samples and pass them in, which keeps the forecaster unit-testable with
 * synthetic time series, exactly like assessStallRisk().
 *
 * Levels:
 *   watch     — confident rising trend, projected to reach the full
 *               threshold within `watchEtaHours`
 *   predicted — confident rising trend, projected within `predictedEtaHours`
 *               (or the node is already at/above the threshold right now)
 *
 * Honesty rules (deliberately conservative — a wrong "none" is safe, a
 * wrong ETA is not):
 *   - fewer than `minSamples` samples, or a span under `minSpanMs`  → none,
 *     'insufficient_data', etaHours = null
 *   - slope at or below `minSlopePctPerHour` (flat or falling disk usage)
 *     → none, 'disk_usage_flat' / 'disk_usage_falling', etaHours = null
 *   - fit quality (r²) below `minR2` (noisy series)
 *     → none, 'noisy_signal', etaHours = null
 *   - currentPercent already at/above `fullThresholdPct`
 *     → predicted, etaHours = 0, 'disk_full_now' (independent of slope —
 *       being full right now doesn't need a projection to be true)
 */

export interface DiskMetricSample {
  /** epoch milliseconds */
  collectedAt: number;
  diskPercent: number | null;
}

export type DiskEtaLevel = 'none' | 'watch' | 'predicted';

export interface DiskEtaOptions {
  /** evaluation time (epoch ms); defaults to Date.now() */
  now?: number;
  /** how far back to fit the trend over (default 6h) */
  windowMs?: number;
  /** minimum samples required for any verdict */
  minSamples?: number;
  /** minimum time span the samples must cover (default 30 min) */
  minSpanMs?: number;
  /** slope (percent/hour) at or below which usage counts as flat/falling */
  minSlopePctPerHour?: number;
  /** minimum r² of the linear fit to trust the projection */
  minR2?: number;
  /** ETA horizon (hours) for a "predicted" verdict */
  predictedEtaHours?: number;
  /** ETA horizon (hours) for a "watch" verdict */
  watchEtaHours?: number;
  /** disk percent counted as "full" for the projection target (default 100) */
  fullThresholdPct?: number;
}

export interface DiskEtaAssessment {
  level: DiskEtaLevel;
  /** estimated hours until disk usage reaches fullThresholdPct; null when
   *  the trend does not support a projection or data is insufficient */
  etaHours: number | null;
  /** etaHours converted to minutes, for parity with stall-predictor's shape */
  etaMinutes: number | null;
  /** 0..1 */
  confidence: number;
  /** machine-readable codes, e.g. 'disk_usage_rising', 'disk_full_now' */
  reasonCodes: string[];
  /** human-readable reason strings (safe for tooltips — numbers only) */
  reasons: string[];
  /** most recent disk_percent in the window; null if no usable sample */
  currentPercent: number | null;
  /** fitted slope, percent/hour (negative = falling) */
  slopePctPerHour: number;
  /** r² of the linear fit, 0 when no fit could be computed */
  r2: number;
  sampleCount: number;
  windowHours: number;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

const DEFAULTS = {
  windowMs: 6 * HOUR_MS,
  minSamples: 6,
  minSpanMs: 30 * MINUTE_MS,
  minSlopePctPerHour: 0.05,
  minR2: 0.35,
  predictedEtaHours: 24,
  watchEtaHours: 24 * 7, // 7 days
  fullThresholdPct: 100,
} as const;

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

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

export function assessDiskFullEta(
  rawSamples: DiskMetricSample[],
  options: DiskEtaOptions = {}
): DiskEtaAssessment {
  const opts = { ...DEFAULTS, ...options };
  const now = opts.now ?? Date.now();
  const windowFrom = now - opts.windowMs;

  const samples = rawSamples
    .filter(
      s =>
        Number.isFinite(s.collectedAt) &&
        s.diskPercent !== null &&
        Number.isFinite(s.diskPercent) &&
        s.collectedAt >= windowFrom &&
        s.collectedAt <= now
    )
    .sort((a, b) => a.collectedAt - b.collectedAt);

  const base: DiskEtaAssessment = {
    level: 'none',
    etaHours: null,
    etaMinutes: null,
    confidence: 0,
    reasonCodes: [],
    reasons: [],
    currentPercent: samples.length > 0 ? round3(samples[samples.length - 1]!.diskPercent as number) : null,
    slopePctPerHour: 0,
    r2: 0,
    sampleCount: samples.length,
    windowHours: round3(opts.windowMs / HOUR_MS),
  };

  if (samples.length < opts.minSamples) {
    base.reasonCodes.push('insufficient_data');
    base.reasons.push(`only ${samples.length} disk-percent samples in the last ${base.windowHours}h`);
    return base;
  }

  const first = samples[0]!;
  const last = samples[samples.length - 1]!;
  const spanMs = last.collectedAt - first.collectedAt;
  if (spanMs < opts.minSpanMs) {
    base.reasonCodes.push('insufficient_data');
    base.reasons.push(`samples only span ${Math.round(spanMs / MINUTE_MS)} min, need at least ${Math.round(opts.minSpanMs / MINUTE_MS)} min`);
    return base;
  }

  const currentPercent = base.currentPercent as number;

  // Already at/over the threshold — this is an observation, not a
  // projection, so it doesn't need (or wait for) a confident trend.
  if (currentPercent >= opts.fullThresholdPct) {
    base.level = 'predicted';
    base.etaHours = 0;
    base.etaMinutes = 0;
    base.confidence = 0.95;
    base.reasonCodes.push('disk_full_now');
    base.reasons.push(`disk usage is already at ${round3(currentPercent)}% (threshold ${opts.fullThresholdPct}%)`);
    return base;
  }

  const fit = linearFit(samples.map(s => ({ x: s.collectedAt / HOUR_MS, y: s.diskPercent as number })));

  if (!fit) {
    base.reasonCodes.push('insufficient_data');
    base.reasons.push('samples do not vary enough in time to fit a trend');
    return base;
  }

  base.slopePctPerHour = round3(fit.slope);
  base.r2 = round3(fit.r2);

  if (fit.slope <= opts.minSlopePctPerHour) {
    base.reasonCodes.push(fit.slope < 0 ? 'disk_usage_falling' : 'disk_usage_flat');
    base.reasons.push(
      `disk usage slope is ${round3(fit.slope)}%/h over the last ${base.windowHours}h — not rising meaningfully`
    );
    return base;
  }

  if (fit.r2 < opts.minR2) {
    base.reasonCodes.push('noisy_signal');
    base.reasons.push(
      `disk usage trend fit is too noisy to trust (r²=${round3(fit.r2)}, need ${opts.minR2})`
    );
    return base;
  }

  const etaHours = (opts.fullThresholdPct - currentPercent) / fit.slope;
  base.etaHours = Math.round(etaHours * 10) / 10;
  base.etaMinutes = Math.round(etaHours * 60);

  base.reasonCodes.push('disk_usage_rising');
  base.reasons.push(
    `disk usage rising ${round3(fit.slope)}%/h from ${round3(currentPercent)}% — projected to reach ${opts.fullThresholdPct}% in ~${base.etaHours}h`
  );

  // Confidence: fit quality + sample density, capped like stall-predictor's.
  let confidence = 0.4;
  if (fit.r2 >= 0.5) confidence += 0.2;
  if (fit.r2 >= 0.75) confidence += 0.15;
  if (samples.length >= opts.minSamples * 2) confidence += 0.1;
  base.confidence = Math.min(0.95, round3(confidence));

  if (etaHours <= opts.predictedEtaHours) {
    base.level = 'predicted';
  } else if (etaHours <= opts.watchEtaHours) {
    base.level = 'watch';
  } else {
    // Confidently rising but so slowly the ETA is beyond the watch horizon —
    // not actionable yet. Keep the ETA (it's a real, well-fit projection,
    // not a garbage one) but don't raise urgency.
    base.level = 'none';
  }

  return base;
}
