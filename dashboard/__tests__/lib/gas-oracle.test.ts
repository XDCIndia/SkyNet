/**
 * Unit tests for the gas oracle estimator math (#494).
 *
 * Covers percentile interpolation, the order-statistic 90% CI, congestion
 * multiplier, utilization mean, and buildEstimate end-to-end for
 * empty-mempool, congestion-spike, and steady-state inputs.
 */
import { describe, it, expect } from 'vitest';
import {
  percentile,
  percentileCI90,
  congestionMultiplier,
  meanUtilization,
  buildEstimate,
  TIER_PERCENTILES,
  FALLBACK_TIERS,
  CONGESTION_MAX_MULTIPLIER,
} from '@/lib/gas-oracle';

describe('percentile', () => {
  it('returns NaN for empty input', () => {
    expect(percentile([], 0.5)).toBeNaN();
  });

  it('returns the single value for a 1-element sample', () => {
    expect(percentile([0.5], 0.25)).toBe(0.5);
    expect(percentile([0.5], 0.75)).toBe(0.5);
  });

  it('computes exact order statistics when the rank lands on an element', () => {
    // n=5, p50 → rank = 0.5*(5-1) = 2 → third element
    expect(percentile([1, 2, 3, 4, 5], 0.5)).toBe(3);
    expect(percentile([1, 2, 3, 4, 5], 0)).toBe(1);
    expect(percentile([1, 2, 3, 4, 5], 1)).toBe(5);
  });

  it('interpolates linearly between ranks (PERCENTILE_CONT semantics)', () => {
    // n=4, p25 → rank = 0.75 → 1 + 0.75*(2-1) = 1.75
    expect(percentile([1, 2, 3, 4], 0.25)).toBeCloseTo(1.75);
    // n=4, p50 → rank = 1.5 → 2.5
    expect(percentile([1, 2, 3, 4], 0.5)).toBeCloseTo(2.5);
  });

  it('clamps out-of-range p', () => {
    expect(percentile([1, 2, 3], -0.5)).toBe(1);
    expect(percentile([1, 2, 3], 1.5)).toBe(3);
  });
});

describe('percentileCI90', () => {
  it('returns NaN bounds for empty input', () => {
    const ci = percentileCI90([], 0.5);
    expect(ci.low).toBeNaN();
    expect(ci.high).toBeNaN();
  });

  it('collapses to the single observed value for n=1', () => {
    expect(percentileCI90([0.5], 0.5)).toEqual({ low: 0.5, high: 0.5 });
  });

  it('contains the point estimate and is ordered', () => {
    const samples = [0.2, 0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65];
    for (const p of [0.25, 0.5, 0.75]) {
      const ci = percentileCI90(samples, p);
      const point = percentile(samples, p);
      expect(ci.low).toBeLessThanOrEqual(point);
      expect(ci.high).toBeGreaterThanOrEqual(point);
      expect(ci.low).toBeLessThanOrEqual(ci.high);
    }
  });

  it('never escapes the observed sample range', () => {
    const samples = [0.2, 0.25, 0.3, 0.35, 0.4];
    for (const p of [0, 0.25, 0.5, 0.75, 1]) {
      const ci = percentileCI90(samples, p);
      expect(ci.low).toBeGreaterThanOrEqual(0.2);
      expect(ci.high).toBeLessThanOrEqual(0.4);
    }
  });

  it('widens as the sample size shrinks', () => {
    const big = Array.from({ length: 100 }, (_, i) => (i + 1) / 100);
    const small = [0.25, 0.5, 0.75, 1.0];
    const widthBig = (() => { const c = percentileCI90(big, 0.5); return c.high - c.low; })();
    const widthSmall = (() => { const c = percentileCI90(small, 0.5); return c.high - c.low; })();
    // Relative to the same 0..1 scale, the small-sample CI must be wider.
    expect(widthSmall).toBeGreaterThan(widthBig);
  });

  it('is symmetric around the median rank for p=0.5', () => {
    const samples = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const ci = percentileCI90(samples, 0.5);
    // n=10, p=0.5 → center=5.5, spread=1.645*sqrt(2.5)≈2.6 → ranks ~[2,9]
    expect(ci.low).toBe(2);
    expect(ci.high).toBe(9);
  });
});

describe('congestionMultiplier', () => {
  it('is 1 below/at the 50% threshold and for unknown utilization', () => {
    expect(congestionMultiplier(null)).toBe(1);
    expect(congestionMultiplier(NaN)).toBe(1);
    expect(congestionMultiplier(0)).toBe(1);
    expect(congestionMultiplier(0.5)).toBe(1);
  });

  it('scales linearly above the threshold', () => {
    expect(congestionMultiplier(0.75)).toBeCloseTo(1.25);
  });

  it('is capped at the max multiplier', () => {
    expect(congestionMultiplier(0.99)).toBeCloseTo(1.49);
    expect(congestionMultiplier(1)).toBe(CONGESTION_MAX_MULTIPLIER);
    // Defensive: ratios above 1 (bad data) must not blow past the cap.
    expect(congestionMultiplier(1.2)).toBe(CONGESTION_MAX_MULTIPLIER);
  });
});

describe('meanUtilization', () => {
  it('returns null for empty or unusable input', () => {
    expect(meanUtilization([])).toBeNull();
    expect(meanUtilization([{ gasUsed: 10, gasLimit: 0 }])).toBeNull();
  });

  it('averages gas_used/gas_limit and skips zero-limit blocks', () => {
    const u = meanUtilization([
      { gasUsed: 5, gasLimit: 10 },
      { gasUsed: 10, gasLimit: 10 },
      { gasUsed: 1, gasLimit: 0 }, // ignored
    ]);
    expect(u).toBeCloseTo(0.75);
  });
});

describe('buildEstimate', () => {
  it('returns fallback defaults with degenerate CIs when there are no samples', () => {
    const est = buildEstimate({ samples: [] });
    expect(est.fallback).toBe(true);
    expect(est.sampleSize).toBe(0);
    expect(est.slow).toEqual({ price: FALLBACK_TIERS.slow, ci90: { low: FALLBACK_TIERS.slow, high: FALLBACK_TIERS.slow } });
    expect(est.standard.price).toBe(FALLBACK_TIERS.standard);
    expect(est.fast.price).toBe(FALLBACK_TIERS.fast);
  });

  it('drops non-positive and non-finite samples (hostile node input)', () => {
    const est = buildEstimate({ samples: [-1, 0, NaN, Infinity, 0.5] });
    expect(est.fallback).toBe(false);
    expect(est.sampleSize).toBe(1);
    expect(est.standard.price).toBe(0.5);
  });

  it('computes steady-state tiers from the sample distribution', () => {
    // 40 samples evenly spread 0.1..4.0 — steady state
    const samples = Array.from({ length: 40 }, (_, i) => 0.1 + i * 0.1);
    const est = buildEstimate({ samples, utilization: 0.3 });
    expect(est.fallback).toBe(false);
    expect(est.sampleSize).toBe(40);
    expect(est.congestionMultiplier).toBe(1); // low utilization → no bump
    expect(est.slow.price).toBeLessThan(est.standard.price);
    expect(est.standard.price).toBeLessThan(est.fast.price);
    expect(est.slow.ci90.low).toBeLessThanOrEqual(est.slow.price);
    expect(est.fast.ci90.high).toBeGreaterThanOrEqual(est.fast.price);
    expect(est.utilization).toBe(0.3);
  });

  it('bumps standard/fast (not slow) during a congestion spike', () => {
    const samples = Array.from({ length: 40 }, () => 1.0);
    const calm = buildEstimate({ samples, utilization: 0.4 });
    const spike = buildEstimate({ samples, utilization: 0.9 });
    expect(spike.congestionMultiplier).toBeCloseTo(1.4);
    expect(spike.slow.price).toBe(calm.slow.price);
    expect(spike.standard.price).toBeCloseTo(calm.standard.price * 1.4, 3);
    expect(spike.fast.price).toBeCloseTo(calm.fast.price * 1.4, 3);
  });

  it('includes the RPC gas price as an additional sample', () => {
    const without = buildEstimate({ samples: [1, 2, 3] });
    const withRpc = buildEstimate({ samples: [1, 2, 3], rpcGasPriceGwei: 100 });
    expect(withRpc.sampleSize).toBe(without.sampleSize + 1);
    // A huge RPC quote shifts the fast tier up.
    expect(withRpc.fast.price).toBeGreaterThan(without.fast.price);
  });

  it('ignores invalid RPC quotes', () => {
    const est = buildEstimate({ samples: [1, 2, 3], rpcGasPriceGwei: -5 });
    expect(est.sampleSize).toBe(3);
  });

  it('tier percentiles stay in slow < standard < fast order even with duplicate values', () => {
    const est = buildEstimate({ samples: [0.5, 0.5, 0.5, 0.5] });
    expect(est.slow.price).toBeLessThanOrEqual(est.standard.price);
    expect(est.standard.price).toBeLessThanOrEqual(est.fast.price);
    expect(TIER_PERCENTILES.slow).toBeLessThan(TIER_PERCENTILES.standard);
  });
});
