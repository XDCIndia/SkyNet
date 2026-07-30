/**
 * Shared measured/unmeasured data contract (#850, #882, #883).
 *
 * The recurring defect this codifies: eight production instances of "absent
 * data rendered as healthy" — #835, #837, #850, #852, #814, the `/alerts`
 * false all-clear, #882, and #896 — all found one at a time, because the fix
 * for the first one (#850) lived in exactly one endpoint
 * (app/api/v1/consensus/health-score/route.ts) instead of somewhere every
 * consumer of an empty/no-writer table could reuse.
 *
 * The rule this module encodes:
 *   - A component whose data source has nothing to measure (no writer, a
 *     collector that's down, a fresh install) reports `measured: false` with
 *     an `unmeasuredReason` — never a fabricated `0` (reads as "failing"),
 *     a fabricated `100`/`'stable'` (reads as "healthy"), or any other
 *     synthesized value standing in for real data.
 *   - An unmeasured component's nominal weight is excluded from the overall
 *     score, and the remaining components' weights are renormalized back up
 *     to 1 (the services/scoring-engine.ts #817 precedent) — never scored as
 *     if the missing component were a 0.
 *   - `status` can be `'unknown'`, not just green/yellow/red: when a
 *     majority of the design weight is unmeasured, the honest answer is "we
 *     don't know", not a verdict computed from a measured rump. A genuinely
 *     unhealthy system with a *measured majority* must still report `red` —
 *     this contract does not make `red` unreachable, it only withholds a
 *     verdict when there isn't enough real signal to render one.
 */

/** A value that may not exist yet — with a required reason when it doesn't. */
export type Measured<T> = { measured: true; value: T } | { measured: false; value: null; reason: string };

export function measuredValue<T>(value: T): Measured<T> {
  return { measured: true, value };
}

export function unmeasured<T>(reason: string): Measured<T> {
  return { measured: false, value: null, reason };
}

/** One input to combineComponents(): a nominal weight plus a score that is `null` when unmeasured. */
export interface ComponentInput<D> {
  key: string;
  /** Nominal design weight. Every input's weight in one combineComponents() call should sum to 1. */
  weight: number;
  /** `null` when this component has no data to score — never a stand-in `0`. */
  score: number | null;
  /** Required (by convention) whenever `score` is `null` — why there is nothing to score. */
  unmeasuredReason?: string;
  /** Raw diagnostic numbers for this component, always populated even when unmeasured. */
  details: D;
}

/** One combined-score component, matching #850/#882's Component<D> shape (app/api/v1/consensus/health-score/route.ts). */
export interface ScoredComponent<D> {
  key: string;
  score: number | null;
  weight: number;
  /** Weight actually applied to overallScore after renormalizing over measured components. 0 when unmeasured. */
  effectiveWeight: number;
  weightedScore: number | null;
  measured: boolean;
  unmeasuredReason?: string;
  details: D;
}

export type HealthStatus = 'green' | 'yellow' | 'red' | 'unknown';

export interface CombinedScore {
  /** `null` only when every component is unmeasured — no signal to score at all. */
  overallScore: number | null;
  status: HealthStatus;
  /** Sum of nominal weights actually backed by data. 1.0 = fully measured. */
  measuredWeight: number;
  components: ScoredComponent<unknown>[];
}

export interface StatusThresholds {
  /** overallScore at/above this -> 'green'. */
  green: number;
  /** overallScore at/above this (and below `green`) -> 'yellow'; below it -> 'red'. */
  yellow: number;
  /**
   * Below this fraction of design weight being measured, the honest answer is
   * 'unknown', not a verdict computed from a measured minority. This is what
   * guarantees status can never read green/yellow/red off a minority of the
   * design weight.
   */
  minMeasuredWeight: number;
}

export const DEFAULT_STATUS_THRESHOLDS: StatusThresholds = {
  green: 80,
  yellow: 50,
  minMeasuredWeight: 0.5,
};

/**
 * Combine weighted components into an overall score, excluding unmeasured
 * components and renormalizing the rest back up to 1 (#850/#817).
 *
 * `overallScore` is computed from each component's *unrounded* weighted
 * score, then rounded once at the end — matching the original
 * health-score/route.ts math exactly (rounding each component individually
 * before summing would produce slightly different totals).
 */
export function combineComponents(
  inputs: ComponentInput<unknown>[],
  thresholds: StatusThresholds = DEFAULT_STATUS_THRESHOLDS
): CombinedScore {
  const measuredWeight = inputs.reduce((sum, c) => sum + (c.score !== null ? c.weight : 0), 0);

  const raw = inputs.map((c) => {
    const effectiveWeight = c.score === null || measuredWeight === 0 ? 0 : c.weight / measuredWeight;
    const weightedScore = c.score === null ? null : c.score * effectiveWeight;
    return { input: c, effectiveWeight, weightedScore };
  });

  const overallScore =
    measuredWeight > 0 ? Math.round(raw.reduce((sum, r) => sum + (r.weightedScore ?? 0), 0)) : null;

  let status: HealthStatus;
  if (overallScore === null || measuredWeight < thresholds.minMeasuredWeight) {
    status = 'unknown';
  } else if (overallScore >= thresholds.green) {
    status = 'green';
  } else if (overallScore >= thresholds.yellow) {
    status = 'yellow';
  } else {
    status = 'red';
  }

  const components: ScoredComponent<unknown>[] = raw.map(({ input, effectiveWeight, weightedScore }) => ({
    key: input.key,
    score: input.score === null ? null : Math.round(input.score),
    weight: input.weight,
    effectiveWeight,
    weightedScore: weightedScore === null ? null : Math.round(weightedScore),
    measured: input.score !== null,
    ...(input.score === null ? { unmeasuredReason: input.unmeasuredReason ?? 'unmeasured' } : {}),
    details: input.details,
  }));

  return {
    overallScore,
    status,
    measuredWeight: parseFloat(measuredWeight.toFixed(2)),
    components,
  };
}

export interface HistoryPoint {
  timestamp: string;
  score: number;
}

export interface MeasuredTrend {
  direction: 'improving' | 'stable' | 'declining' | null;
  change: number | null;
  measured: boolean;
  unmeasuredReason?: string;
}

/**
 * Compute a trend direction/change from a history series, honestly reporting
 * `measured: false` instead of defaulting to a fabricated 'stable' (#882,
 * #896) when the source table has no writer or too few points in the window.
 *
 * `hasWriter` must come from an all-time existence check (e.g.
 * `SELECT EXISTS (SELECT 1 FROM skynet.<table>)`, no time window) — a
 * windowed history array being empty is ambiguous between "no writer ever"
 * and "genuinely nothing new in this window"; `hasWriter` is what
 * disambiguates the two.
 */
export function computeTrend(
  history: HistoryPoint[],
  hasWriter: boolean,
  opts: { improveThreshold?: number; declineThreshold?: number; noWriterReason?: string } = {}
): MeasuredTrend {
  const improveThreshold = opts.improveThreshold ?? 5;
  const declineThreshold = opts.declineThreshold ?? -5;

  const measured = hasWriter && history.length >= 2;
  if (!measured) {
    return {
      direction: null,
      change: null,
      measured: false,
      unmeasuredReason: !hasWriter
        ? (opts.noWriterReason ?? 'no writer (table has never been populated)')
        : 'fewer than 2 history points in the requested window',
    };
  }

  const first = history[0]!;
  const last = history[history.length - 1]!;
  const change = last.score - first.score;
  return {
    direction: change > improveThreshold ? 'improving' : change < declineThreshold ? 'declining' : 'stable',
    change: Math.round(change),
    measured: true,
  };
}
