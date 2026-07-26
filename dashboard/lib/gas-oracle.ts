/**
 * Gas oracle estimator (#494).
 *
 * Pure, dependency-free math for the /api/v1/gas/oracle endpoint so the
 * percentile / confidence-interval logic is unit-testable without a DB or RPC.
 *
 * Model (v1):
 *   - Samples: recent `gasPrice` values reported by nodes (skynet.node_metrics)
 *     plus the live `eth_gasPrice` RPC reading when available.
 *   - Tiers: slow = p25, standard = p50, fast = p75 of the sample distribution.
 *   - 90% CI per tier: non-parametric order-statistic interval. For n sorted
 *     samples the p-th percentile lives near rank (n+1)*p; the interval covers
 *     the ranks within ± z * sqrt(n·p·(1−p)) (binomial normal approximation,
 *     z = 1.645 for 90%). This widens naturally when samples are few or
 *     dispersed and never invents precision we don't have.
 *   - Congestion: mean gas_used/gas_limit over recent blocks. When utilization
 *     exceeds 50% the standard/fast tiers are scaled up linearly (capped at
 *     1.5×) — a heuristic stand-in for EIP-1559 base-fee pressure, which XDC
 *     clients do not yet expose consistently.
 */

export const GAS_ORACLE_MODEL_VERSION = 'v1-percentile-ci';

/** z-score for a two-sided 90% confidence interval. */
const Z_90 = 1.645;

/** Tier percentile cut points. */
export const TIER_PERCENTILES = { slow: 0.25, standard: 0.50, fast: 0.75 } as const;

export type GasTier = keyof typeof TIER_PERCENTILES;

/** Utilization above which tier prices are scaled up. */
export const CONGESTION_THRESHOLD = 0.5;
/** Hard cap on the congestion multiplier so a full block can't send estimates to the moon. */
export const CONGESTION_MAX_MULTIPLIER = 1.5;

/** Fallback tier prices (Gwei) when no samples are available at all. */
export const FALLBACK_TIERS: Record<GasTier, number> = {
  slow: 0.25,
  standard: 0.5,
  fast: 1.0,
};

export interface ConfidenceInterval {
  low: number;
  high: number;
}

export interface TierEstimate {
  price: number;
  ci90: ConfidenceInterval;
}

export interface OracleEstimate {
  slow: TierEstimate;
  standard: TierEstimate;
  fast: TierEstimate;
  /** Number of gas-price samples the estimate is based on (RPC sample included). */
  sampleSize: number;
  /** Mean gas_used/gas_limit across sampled recent blocks, or null when unknown. */
  utilization: number | null;
  /** Multiplier applied to standard/fast tiers due to congestion (1 = none). */
  congestionMultiplier: number;
  /** True when no samples were available and fallback defaults were returned. */
  fallback: boolean;
}

/** Round to 4 decimals — Gwei estimates don't need more precision than that. */
function round4(x: number): number {
  return Math.round(x * 10000) / 10000;
}

/**
 * Continuous percentile (PERCENTILE_CONT semantics): linear interpolation
 * between closest ranks. `values` must be sorted ascending; p in [0, 1].
 * Returns NaN for an empty array — callers must guard.
 */
export function percentile(sortedAsc: readonly number[], p: number): number {
  const n = sortedAsc.length;
  if (n === 0) return NaN;
  const first = sortedAsc[0] as number; // length checked above
  if (n === 1) return first;
  const clamped = Math.min(1, Math.max(0, p));
  const rank = clamped * (n - 1);
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  const loVal = sortedAsc[lower] as number;
  const hiVal = sortedAsc[upper] as number;
  if (lower === upper) return loVal;
  const frac = rank - lower;
  return loVal + frac * (hiVal - loVal);
}

/**
 * Non-parametric 90% confidence interval for the p-th percentile, using the
 * binomial order-statistic method (normal approximation for the rank bounds).
 *
 * `values` must be sorted ascending. For small/degenerate samples the interval
 * collapses to the observed min/max or the single observed value.
 */
export function percentileCI90(sortedAsc: readonly number[], p: number): ConfidenceInterval {
  const n = sortedAsc.length;
  if (n === 0) return { low: NaN, high: NaN };
  const first = sortedAsc[0] as number; // length checked above
  if (n === 1) return { low: first, high: first };

  const clamped = Math.min(1, Math.max(0, p));
  const spread = Z_90 * Math.sqrt(n * clamped * (1 - clamped));
  const center = (n + 1) * clamped;
  // 1-indexed ranks, clamped into [1, n].
  const loRank = Math.min(n, Math.max(1, Math.floor(center - spread)));
  const hiRank = Math.min(n, Math.max(1, Math.ceil(center + spread)));

  return {
    low: sortedAsc[loRank - 1] as number,
    high: sortedAsc[hiRank - 1] as number,
  };
}

/**
 * Congestion multiplier from mean block utilization (gas_used/gas_limit).
 * ≤ 50% utilization → 1.0 (no adjustment); above that, scale linearly up to
 * CONGESTION_MAX_MULTIPLIER. Null/invalid utilization → 1.0 (no data, no lie).
 */
export function congestionMultiplier(utilization: number | null): number {
  if (utilization === null || !Number.isFinite(utilization)) return 1;
  if (utilization <= CONGESTION_THRESHOLD) return 1;
  return Math.min(CONGESTION_MAX_MULTIPLIER, 1 + (utilization - CONGESTION_THRESHOLD));
}

/**
 * Mean utilization of recent blocks. Blocks with a missing/zero gas_limit are
 * ignored (can't compute a ratio); returns null when nothing usable remains.
 */
export function meanUtilization(blocks: readonly { gasUsed: number; gasLimit: number }[]): number | null {
  const ratios = blocks
    .filter((b) => Number.isFinite(b.gasUsed) && Number.isFinite(b.gasLimit) && b.gasLimit > 0)
    .map((b) => b.gasUsed / b.gasLimit);
  if (ratios.length === 0) return null;
  return ratios.reduce((a, b) => a + b, 0) / ratios.length;
}

/**
 * Build the tiered oracle estimate from gas-price samples (Gwei).
 *
 * - Non-positive/non-finite samples are dropped (nodes report hostile garbage).
 * - The live RPC eth_gasPrice reading, when available, is included as one
 *   additional sample so the oracle reflects what a node would quote right now.
 * - With zero usable samples the fallback defaults are returned with
 *   `fallback: true` and a degenerate (point) CI.
 */
export function buildEstimate(input: {
  samples: readonly number[];
  rpcGasPriceGwei?: number | null;
  utilization?: number | null;
}): OracleEstimate {
  const utilization = input.utilization ?? null;
  const multiplier = congestionMultiplier(utilization);

  const clean = input.samples.filter((v) => Number.isFinite(v) && v > 0);
  if (input.rpcGasPriceGwei != null && Number.isFinite(input.rpcGasPriceGwei) && input.rpcGasPriceGwei > 0) {
    clean.push(input.rpcGasPriceGwei);
  }
  clean.sort((a, b) => a - b);

  if (clean.length === 0) {
    const point = (price: number): TierEstimate => ({ price, ci90: { low: price, high: price } });
    return {
      slow: point(FALLBACK_TIERS.slow),
      standard: point(FALLBACK_TIERS.standard),
      fast: point(FALLBACK_TIERS.fast),
      sampleSize: 0,
      utilization,
      congestionMultiplier: multiplier,
      fallback: true,
    };
  }

  const tier = (p: number, scale: number): TierEstimate => {
    const ci = percentileCI90(clean, p);
    return {
      price: round4(percentile(clean, p) * scale),
      ci90: { low: round4(ci.low * scale), high: round4(ci.high * scale) },
    };
  };

  return {
    slow: tier(TIER_PERCENTILES.slow, 1),
    standard: tier(TIER_PERCENTILES.standard, multiplier),
    fast: tier(TIER_PERCENTILES.fast, multiplier),
    sampleSize: clean.length,
    utilization,
    congestionMultiplier: multiplier,
    fallback: false,
  };
}
