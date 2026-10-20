/**
 * Masternode performance percentile rank vs the active set — Issue #1156.
 *
 * Pure functions over the outputs of lib/validator-health-scorecard.ts plus a
 * per-validator sealing window over the last N epochs. A percentile answers
 * "what share of the active set does this masternode beat", so 100 is best
 * for every metric (higher signing rate, higher seal share, higher score).
 */

import type { SealingWindow, ValidatorHealthScore } from './validator-health-scorecard';

export const DEFAULT_PERCENTILE_EPOCHS = 10;
export const MAX_PERCENTILE_EPOCHS = 2000;

export type PercentileMetric = 'signingRate' | 'sealShare' | 'healthScore';

export type ValidatorPercentiles = Record<PercentileMetric, number | null>;

/**
 * Mid-rank percentile (0-100, one decimal) of `value` within `population`:
 * (below + 0.5 * equal) / n. Ties share the same rank; the value itself is
 * counted in the population. Returns null when the population has fewer than
 * two members — a lone validator has nothing to be compared with.
 */
export function percentileRank(value: number, population: readonly number[]): number | null {
  const set = population.filter((v) => Number.isFinite(v));
  if (set.length < 2 || !Number.isFinite(value)) return null;
  let below = 0;
  let equal = 0;
  for (const v of set) {
    if (v < value) below++;
    else if (v === value) equal++;
  }
  return Math.round(((below + 0.5 * equal) / set.length) * 1000) / 10;
}

interface MetricRow {
  masternode: string;
  signingRate: number | null;
  sealShare: number | null;
  healthScore: number | null;
}

/** Per-validator metric values; null when the validator has no evidence. */
export function buildMetricRows(
  scores: readonly ValidatorHealthScore[],
  sealing: ReadonlyMap<string, SealingWindow>,
): MetricRow[] {
  let totalSealed = 0;
  for (const w of sealing.values()) totalSealed += Math.max(0, w.sealedSlots);
  return scores.map((s) => {
    const w = sealing.get(s.masternode);
    const assigned = w ? Math.max(0, w.assignedSlots) : 0;
    return {
      masternode: s.masternode,
      signingRate: w && assigned > 0 ? (Math.max(0, w.sealedSlots) / assigned) * 100 : null,
      sealShare: w && totalSealed > 0 ? (Math.max(0, w.sealedSlots) / totalSealed) * 100 : null,
      healthScore: s.score,
    };
  });
}

/**
 * Percentiles for every validator in `population` (the active set), keyed by
 * masternode address. Validators without evidence for a metric get null for it.
 */
export function computePercentiles(
  population: readonly ValidatorHealthScore[],
  sealing: ReadonlyMap<string, SealingWindow>,
): Map<string, ValidatorPercentiles> {
  const rows = buildMetricRows(population, sealing);
  const pool = (m: PercentileMetric): number[] =>
    rows.map((r) => r[m]).filter((v): v is number => v !== null);
  const pools = { signingRate: pool('signingRate'), sealShare: pool('sealShare'), healthScore: pool('healthScore') };
  const out = new Map<string, ValidatorPercentiles>();
  for (const r of rows) {
    out.set(r.masternode, {
      signingRate: r.signingRate === null ? null : percentileRank(r.signingRate, pools.signingRate),
      sealShare: r.sealShare === null ? null : percentileRank(r.sealShare, pools.sealShare),
      healthScore: r.healthScore === null ? null : percentileRank(r.healthScore, pools.healthScore),
    });
  }
  return out;
}

/** Parse the `epochs` query param: integer 1..MAX, default 10; null when invalid. */
export function parseEpochsParam(raw: string | null): number | null {
  if (raw === null) return DEFAULT_PERCENTILE_EPOCHS;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= MAX_PERCENTILE_EPOCHS ? n : null;
}
