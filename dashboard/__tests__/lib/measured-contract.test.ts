/**
 * Tests for lib/measured-contract.ts (#883).
 *
 * This module extracts the measured/unmeasured scoring contract #850
 * established (and #882 extended to `trend`) out of
 * app/api/v1/consensus/health-score/route.ts — the one endpoint it used to
 * live in — so every consumer of a possibly-empty/no-writer table
 * (starting with services/consensus-war-room.ts, #896) can share it instead
 * of re-deriving (or, as happened eight times now, omitting) it locally.
 *
 * The three properties #883 requires every adopter to prove:
 *   1. An unmeasured source yields `measured: false` with a reason — never
 *      a fabricated value.
 *   2. Renormalized weights always sum to 1 across the measured components.
 *   3. A genuinely unhealthy, majority-measured system still reports `red`
 *      — the contract must not make `red` unreachable while fixing false
 *      alarms.
 */

import { describe, it, expect } from 'vitest';
import {
  combineComponents,
  computeTrend,
  measuredValue,
  unmeasured,
  DEFAULT_STATUS_THRESHOLDS,
  type ComponentInput,
} from '@/lib/measured-contract';

describe('measuredValue / unmeasured', () => {
  it('measuredValue wraps a real value with measured: true', () => {
    expect(measuredValue(42)).toEqual({ measured: true, value: 42 });
  });

  it('unmeasured carries a required reason and a null value', () => {
    expect(unmeasured('no writer for skynet.foo')).toEqual({
      measured: false,
      value: null,
      reason: 'no writer for skynet.foo',
    });
  });
});

describe('combineComponents', () => {
  const threeEqualInputs = (scores: (number | null)[]): ComponentInput<null>[] =>
    scores.map((score, i) => ({
      key: `c${i}`,
      weight: 1 / 3,
      score,
      unmeasuredReason: score === null ? `component ${i} unmeasured` : undefined,
      details: null,
    }));

  it('every component measured: overallScore is the plain weighted average, status green, weights sum to 1', () => {
    const result = combineComponents([
      { key: 'a', weight: 0.4, score: 100, details: null },
      { key: 'b', weight: 0.3, score: 100, details: null },
      { key: 'c', weight: 0.3, score: 100, details: null },
    ]);

    expect(result.overallScore).toBe(100);
    expect(result.status).toBe('green');
    expect(result.measuredWeight).toBe(1);
    const weightSum = result.components.reduce((sum, c) => sum + c.effectiveWeight, 0);
    expect(weightSum).toBeCloseTo(1, 10);
  });

  it('an unmeasured component yields measured: false, score/weightedScore null, effectiveWeight 0, and a carried reason — never a fabricated 0', () => {
    const result = combineComponents([
      { key: 'a', weight: 0.4, score: 100, details: null },
      { key: 'b', weight: 0.3, score: null, unmeasuredReason: 'no writer for skynet.qc_metrics', details: null },
      { key: 'c', weight: 0.3, score: 100, details: null },
    ]);

    const b = result.components.find((c) => c.key === 'b')!;
    expect(b.measured).toBe(false);
    expect(b.score).toBeNull();
    expect(b.weightedScore).toBeNull();
    expect(b.effectiveWeight).toBe(0);
    expect(b.unmeasuredReason).toBe('no writer for skynet.qc_metrics');
  });

  it('renormalizes the remaining weights back up to 1 when one of three equal-weight components is unmeasured', () => {
    const result = combineComponents(threeEqualInputs([80, null, 60]));

    // measuredWeight is rounded to 2dp for display (matching the original
    // health-score/route.ts behavior); effectiveWeight below is computed
    // against the unrounded internal sum, so it still sums to 1 precisely.
    expect(result.measuredWeight).toBeCloseTo(2 / 3, 2);
    const weightSum = result.components.reduce((sum, c) => sum + c.effectiveWeight, 0);
    expect(weightSum).toBeCloseTo(1, 10);
    // overallScore = round(80*0.5 + 60*0.5) = 70
    expect(result.overallScore).toBe(70);
  });

  it('renormalized weights still sum to 1 for every possible count of unmeasured components (0, 1, 2, 3 of 3)', () => {
    const combos: (number | null)[][] = [
      [80, 60, 90],
      [80, null, 90],
      [80, null, null],
      [null, null, null],
    ];
    for (const scores of combos) {
      const result = combineComponents(threeEqualInputs(scores));
      const weightSum = result.components.reduce((sum, c) => sum + c.effectiveWeight, 0);
      // All-unmeasured has no weight to renormalize (measuredWeight 0); every
      // other case must sum to exactly 1.
      if (result.measuredWeight > 0) {
        expect(weightSum).toBeCloseTo(1, 10);
      } else {
        expect(weightSum).toBe(0);
      }
    }
  });

  it('yields overallScore null and status unknown — never a fabricated red — when every component is unmeasured', () => {
    const result = combineComponents(threeEqualInputs([null, null, null]));

    expect(result.overallScore).toBeNull();
    expect(result.measuredWeight).toBe(0);
    expect(result.status).toBe('unknown');
    expect(result.status).not.toBe('red');
  });

  it('yields status unknown (not a verdict computed off a rump) when measured weight is a minority', () => {
    // Only 0.3 of 1.0 measured — below the default 0.5 threshold.
    const result = combineComponents([
      { key: 'a', weight: 0.4, score: null, unmeasuredReason: 'unmeasured', details: null },
      { key: 'b', weight: 0.3, score: 100, details: null },
      { key: 'c', weight: 0.3, score: null, unmeasuredReason: 'unmeasured', details: null },
    ]);

    expect(result.measuredWeight).toBeCloseTo(0.3, 10);
    expect(result.status).toBe('unknown');
    expect(result.status).not.toBe('green');
  });

  it('still reports red for a genuinely unhealthy system with a measured majority — red stays reachable', () => {
    // 0.7 of 1.0 measured, all low scores.
    const result = combineComponents([
      { key: 'a', weight: 0.4, score: 10, details: null },
      { key: 'b', weight: 0.3, score: null, unmeasuredReason: 'unmeasured', details: null },
      { key: 'c', weight: 0.3, score: 5, details: null },
    ]);

    expect(result.measuredWeight).toBeCloseTo(0.7, 10);
    expect(result.overallScore).toBeLessThan(50);
    expect(result.status).toBe('red');
  });

  it('reports yellow for a mid-range, majority-measured score', () => {
    const result = combineComponents([
      { key: 'a', weight: 0.5, score: 60, details: null },
      { key: 'b', weight: 0.5, score: 65, details: null },
    ]);
    expect(result.status).toBe('yellow');
  });

  it('respects custom status thresholds', () => {
    const result = combineComponents(
      [
        { key: 'a', weight: 1, score: 91, details: null },
      ],
      { green: 90, yellow: 60, minMeasuredWeight: 0.5 }
    );
    expect(result.status).toBe('green');
  });

  it('preserves each component key, weight and details verbatim', () => {
    const result = combineComponents([
      { key: 'participation', weight: 0.4, score: 100, details: { activeValidators: 108 } },
    ]);
    expect(result.components[0]).toMatchObject({
      key: 'participation',
      weight: 0.4,
      details: { activeValidators: 108 },
    });
  });
});

describe('computeTrend', () => {
  it('is unmeasured with a "no writer" reason when hasWriter is false, even with a history array present', () => {
    const trend = computeTrend(
      [
        { timestamp: 't1', score: 70 },
        { timestamp: 't2', score: 85 },
      ],
      false
    );
    expect(trend.measured).toBe(false);
    expect(trend.direction).toBeNull();
    expect(trend.change).toBeNull();
    expect(trend.unmeasuredReason).toBe('no writer (table has never been populated)');
  });

  it('never falls back to a fabricated "stable" — direction/change are null, not defaulted, when unmeasured', () => {
    const trend = computeTrend([], false);
    expect(trend.direction).not.toBe('stable');
    expect(trend.direction).toBeNull();
    expect(trend.change).not.toBe(0);
    expect(trend.change).toBeNull();
  });

  it('is unmeasured with a distinct reason when there is a writer but fewer than 2 points', () => {
    const trend = computeTrend([{ timestamp: 't1', score: 70 }], true);
    expect(trend.measured).toBe(false);
    expect(trend.unmeasuredReason).toBe('fewer than 2 history points in the requested window');
  });

  it('uses a custom noWriterReason when provided', () => {
    const trend = computeTrend([], false, { noWriterReason: 'no writer for skynet.consensus_health (table has never been populated)' });
    expect(trend.unmeasuredReason).toBe('no writer for skynet.consensus_health (table has never been populated)');
  });

  it('reports improving/declining/stable directions from a real, sufficiently-long history', () => {
    expect(
      computeTrend([{ timestamp: 't1', score: 70 }, { timestamp: 't2', score: 90 }], true).direction
    ).toBe('improving');
    expect(
      computeTrend([{ timestamp: 't1', score: 90 }, { timestamp: 't2', score: 70 }], true).direction
    ).toBe('declining');
    expect(
      computeTrend([{ timestamp: 't1', score: 80 }, { timestamp: 't2', score: 82 }], true).direction
    ).toBe('stable');
  });

  it('measured trend has no unmeasuredReason', () => {
    const trend = computeTrend([{ timestamp: 't1', score: 70 }, { timestamp: 't2', score: 90 }], true);
    expect(trend.measured).toBe(true);
    expect(trend.unmeasuredReason).toBeUndefined();
  });
});
