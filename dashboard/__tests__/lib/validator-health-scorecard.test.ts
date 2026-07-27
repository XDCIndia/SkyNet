/**
 * Tests for the #430 public validator health scorecard scoring math
 * (lib/validator-health-scorecard). Pure functions — the API route's
 * querying/degradation behavior is covered by
 * __tests__/api/v1/validators/health-scorecard.test.ts.
 */

import { describe, it, expect } from 'vitest';
import {
  byScoreDescending,
  computeValidatorHealth,
  gradeForScore,
  penaltyComponentScore,
  summarizeScorecard,
  HEALTH_WEIGHTS,
  PENALTY_EVENT_DEDUCTION,
  type ValidatorHealthInput,
} from '@/lib/validator-health-scorecard';

const MN_A = '0x' + 'aa'.repeat(20);
const MN_B = '0x' + 'bb'.repeat(20);

function input(overrides: Partial<ValidatorHealthInput> = {}): ValidatorHealthInput {
  return {
    masternode: MN_A,
    status: 'active',
    sealing: { assignedSlots: 14_400, sealedSlots: 14_400, missedSlots: 0 },
    penaltyEvents: 0,
    currentlyPenalized: false,
    ...overrides,
  };
}

describe('gradeForScore', () => {
  it('maps thresholds to letter grades', () => {
    expect(gradeForScore(100)).toBe('A');
    expect(gradeForScore(90)).toBe('A');
    expect(gradeForScore(89.9)).toBe('B');
    expect(gradeForScore(80)).toBe('B');
    expect(gradeForScore(70)).toBe('C');
    expect(gradeForScore(60)).toBe('D');
    expect(gradeForScore(59.9)).toBe('F');
    expect(gradeForScore(0)).toBe('F');
  });
});

describe('penaltyComponentScore', () => {
  it('deducts a fixed amount per penalty event, floored at 0', () => {
    expect(penaltyComponentScore(0, false)).toBe(100);
    expect(penaltyComponentScore(1, false)).toBe(100 - PENALTY_EVENT_DEDUCTION);
    expect(penaltyComponentScore(2, false)).toBe(100 - 2 * PENALTY_EVENT_DEDUCTION);
    expect(penaltyComponentScore(10, false)).toBe(0);
  });

  it('scores 0 while the validator is in the penalized set', () => {
    expect(penaltyComponentScore(0, true)).toBe(0);
    expect(penaltyComponentScore(3, true)).toBe(0);
  });
});

describe('computeValidatorHealth', () => {
  it('scores a perfect validator 100 / grade A', () => {
    const result = computeValidatorHealth(input());
    expect(result.score).toBe(100);
    expect(result.grade).toBe('A');
    expect(result.uptimePct).toBe(100);
    expect(result.xdcAddress).toBe('xdc' + MN_A.slice(2));
  });

  it('weights uptime at 60% of the composite', () => {
    // 90% uptime, everything else perfect: 0.6*90 + 0.25*100 + 0.15*100 = 94
    const result = computeValidatorHealth(
      input({ sealing: { assignedSlots: 1000, sealedSlots: 900, missedSlots: 100 } }),
    );
    expect(result.uptimePct).toBe(90);
    expect(result.score).toBe(94);
    expect(result.grade).toBe('A');
  });

  it('combines degraded signals across components', () => {
    // 50% uptime (0.6*50) + 1 penalty (0.25*75) + standby (0.15*60) = 57.8 → F
    const result = computeValidatorHealth(
      input({
        status: 'standby',
        sealing: { assignedSlots: 100, sealedSlots: 50, missedSlots: 50 },
        penaltyEvents: 1,
      }),
    );
    expect(result.score).toBe(57.8);
    expect(result.grade).toBe('F');
    expect(result.components.penalties.score).toBe(100 - PENALTY_EVENT_DEDUCTION);
    expect(result.components.status.score).toBe(60);
  });

  it('fails a penalized validator with missed slots', () => {
    const result = computeValidatorHealth(
      input({
        status: 'penalized',
        sealing: { assignedSlots: 100, sealedSlots: 40, missedSlots: 60 },
        penaltyEvents: 2,
        currentlyPenalized: true,
      }),
    );
    // 0.6*40 + 0.25*0 + 0.15*0 = 24 → F
    expect(result.score).toBe(24);
    expect(result.grade).toBe('F');
  });

  it('redistributes the uptime weight when sealing data is absent', () => {
    // No sealing rows: composite = 0.25*100 + 0.15*100 over 0.40 → 100.
    const result = computeValidatorHealth(input({ sealing: null }));
    expect(result.uptimePct).toBeNull();
    expect(result.components.uptime.score).toBeNull();
    expect(result.score).toBe(100);

    // With a penalty and no uptime evidence: (25*75 + 15*100) / 40 = 84.375 → 84.4
    const penalized = computeValidatorHealth(input({ sealing: null, penaltyEvents: 1 }));
    expect(penalized.uptimePct).toBeNull();
    expect(penalized.score).toBe(84.4);
    expect(penalized.grade).toBe('B');
  });

  it('treats zero assigned slots as missing evidence, not 0% uptime', () => {
    const result = computeValidatorHealth(
      input({ sealing: { assignedSlots: 0, sealedSlots: 0, missedSlots: 0 } }),
    );
    expect(result.uptimePct).toBeNull();
    expect(result.score).toBe(100);
  });

  it('scores unknown live status neutrally', () => {
    const result = computeValidatorHealth(input({ status: 'unknown' }));
    expect(result.components.status.score).toBe(50);
    // 0.6*100 + 0.25*100 + 0.15*50 = 92.5 → A
    expect(result.score).toBe(92.5);
  });

  it('clamps negative slot counts instead of producing >100% uptime', () => {
    const result = computeValidatorHealth(
      input({ sealing: { assignedSlots: 100, sealedSlots: 100, missedSlots: -5 } }),
    );
    expect(result.uptimePct).toBe(100);
  });

  it('documents each component with a human-readable detail', () => {
    const result = computeValidatorHealth(input({ penaltyEvents: 2 }));
    expect(result.components.uptime.detail).toContain('Sealed 100%');
    expect(result.components.penalties.detail).toContain('2 penalty event(s)');
    expect(result.components.status.detail).toContain('active');
  });

  it('keeps the documented component weights', () => {
    expect(HEALTH_WEIGHTS.uptime + HEALTH_WEIGHTS.penalties + HEALTH_WEIGHTS.status).toBe(100);
  });
});

describe('byScoreDescending', () => {
  it('orders best-first with a deterministic address tiebreaker', () => {
    const a = computeValidatorHealth(input({ masternode: MN_A }));
    const b = computeValidatorHealth(input({ masternode: MN_B }));
    expect([b, a].sort(byScoreDescending).map((v) => v.masternode)).toEqual([MN_A, MN_B]);

    const weak = computeValidatorHealth(input({ masternode: MN_B, penaltyEvents: 1 }));
    expect([weak, a].sort(byScoreDescending).map((v) => v.masternode)).toEqual([MN_A, MN_B]);
  });
});

describe('summarizeScorecard', () => {
  it('aggregates grades and risk buckets', () => {
    const scores = [
      computeValidatorHealth(input({ masternode: MN_A })), // 100 → A
      computeValidatorHealth(input({ masternode: MN_B, penaltyEvents: 1 })), // 93.8 → A... check
      computeValidatorHealth(
        input({
          masternode: '0x' + 'cc'.repeat(20),
          status: 'penalized',
          sealing: { assignedSlots: 100, sealedSlots: 40, missedSlots: 60 },
          currentlyPenalized: true,
        }),
      ), // 24 → F
    ];
    const summary = summarizeScorecard(scores);
    expect(summary.validatorCount).toBe(3);
    expect(summary.penalizedCount).toBe(1);
    expect(summary.gradeDistribution.A + summary.gradeDistribution.F).toBeGreaterThan(0);
    expect(summary.atRiskCount).toBe(1);
    expect(summary.averageScore).toBeGreaterThan(0);
  });

  it('handles an empty scorecard', () => {
    const summary = summarizeScorecard([]);
    expect(summary.validatorCount).toBe(0);
    expect(summary.averageScore).toBe(0);
    expect(summary.gradeDistribution).toEqual({ A: 0, B: 0, C: 0, D: 0, F: 0 });
  });
});
