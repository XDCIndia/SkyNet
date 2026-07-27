import { describe, it, expect } from 'vitest';
import {
  DEFAULT_FAST_BURN_THRESHOLD,
  DEFAULT_SLO_TARGET_PCT,
  DEFAULT_SLO_WINDOW_DAYS,
  DEFAULT_SLOW_BURN_THRESHOLD,
  EPOCHS_PER_DAY,
  FAST_BURN_WINDOW_EPOCHS,
  SLOW_BURN_WINDOW_EPOCHS,
  allowedErrorRate,
  computeBurnRate,
  computeErrorBudget,
  computeValidatorSlo,
  evaluateBurnRateSeverity,
  getDefaultSloConfig,
  parseSloOverrides,
  sloAlertFingerprint,
  worstSeverity,
  type SealingAggregate,
  type SloConfig,
} from '@/lib/slo-budgets';

const MN_A = '0x' + 'aa'.repeat(20);
const MN_B = '0x' + 'bb'.repeat(20);

const CONFIG: SloConfig = {
  targetPct: 99.5,
  windowDays: 30,
  fastBurnThreshold: 10,
  slowBurnThreshold: 2,
};

function agg(masternode: string, assigned: number, missed: number): SealingAggregate {
  return { masternode, assignedSlots: assigned, sealedSlots: assigned - missed, missedSlots: missed };
}

describe('epoch-window constants (#639)', () => {
  it('derives 48 epochs/day from 30-minute epochs', () => {
    expect(EPOCHS_PER_DAY).toBe(48);
    expect(FAST_BURN_WINDOW_EPOCHS).toBe(12); // ~6h
    expect(SLOW_BURN_WINDOW_EPOCHS).toBe(144); // ~3d
  });
});

describe('getDefaultSloConfig', () => {
  it('returns defaults when env vars are unset', () => {
    const config = getDefaultSloConfig({} as NodeJS.ProcessEnv);
    expect(config).toEqual({
      targetPct: DEFAULT_SLO_TARGET_PCT,
      windowDays: DEFAULT_SLO_WINDOW_DAYS,
      fastBurnThreshold: DEFAULT_FAST_BURN_THRESHOLD,
      slowBurnThreshold: DEFAULT_SLOW_BURN_THRESHOLD,
    });
  });

  it('parses valid env overrides', () => {
    const config = getDefaultSloConfig({
      VALIDATOR_SLO_TARGET_PCT: '99.9',
      VALIDATOR_SLO_WINDOW_DAYS: '14',
      VALIDATOR_SLO_FAST_BURN: '6',
      VALIDATOR_SLO_SLOW_BURN: '1.5',
    } as unknown as NodeJS.ProcessEnv);
    expect(config).toEqual({
      targetPct: 99.9,
      windowDays: 14,
      fastBurnThreshold: 6,
      slowBurnThreshold: 1.5,
    });
  });

  it('falls back per-field on invalid env values', () => {
    const config = getDefaultSloConfig({
      VALIDATOR_SLO_TARGET_PCT: '150',
      VALIDATOR_SLO_WINDOW_DAYS: '0',
      VALIDATOR_SLO_FAST_BURN: 'abc',
      VALIDATOR_SLO_SLOW_BURN: '-1',
    } as unknown as NodeJS.ProcessEnv);
    expect(config.targetPct).toBe(DEFAULT_SLO_TARGET_PCT);
    expect(config.windowDays).toBe(DEFAULT_SLO_WINDOW_DAYS);
    expect(config.fastBurnThreshold).toBe(DEFAULT_FAST_BURN_THRESHOLD);
    expect(config.slowBurnThreshold).toBe(DEFAULT_SLOW_BURN_THRESHOLD);
  });
});

describe('parseSloOverrides', () => {
  it('accepts absent params', () => {
    expect(parseSloOverrides(null, null)).toEqual({ overrides: {}, error: null });
  });

  it('parses valid target and days', () => {
    expect(parseSloOverrides('99.9', '14')).toEqual({
      overrides: { targetPct: 99.9, windowDays: 14 },
      error: null,
    });
  });

  it('rejects out-of-range targets', () => {
    expect(parseSloOverrides('100', null).error).toMatch(/Invalid target/);
    expect(parseSloOverrides('0', null).error).toMatch(/Invalid target/);
    expect(parseSloOverrides('abc', null).error).toMatch(/Invalid target/);
  });

  it('rejects out-of-range windows', () => {
    expect(parseSloOverrides(null, '0').error).toMatch(/Invalid days/);
    expect(parseSloOverrides(null, '91').error).toMatch(/Invalid days/);
    expect(parseSloOverrides(null, '1.5').error).toMatch(/Invalid days/);
  });
});

describe('computeErrorBudget', () => {
  it('computes budget, consumption and remaining share', () => {
    // 99.5% over 10,000 assigned slots -> 50-slot budget.
    const budget = computeErrorBudget(agg(MN_A, 10_000, 25), CONFIG);
    expect(budget.uptimePct).toBe(99.75);
    expect(budget.budgetSlots).toBe(50);
    expect(budget.consumedSlots).toBe(25);
    expect(budget.remainingSlots).toBe(25);
    expect(budget.remainingPct).toBe(50);
    expect(budget.exhausted).toBe(false);
  });

  it('flags an exhausted budget', () => {
    const budget = computeErrorBudget(agg(MN_A, 10_000, 60), CONFIG);
    expect(budget.remainingSlots).toBe(-10);
    expect(budget.remainingPct).toBe(-20);
    expect(budget.exhausted).toBe(true);
  });

  it('reports nulls instead of fake perfection when no slots were assigned', () => {
    const budget = computeErrorBudget(agg(MN_A, 0, 0), CONFIG);
    expect(budget.uptimePct).toBeNull();
    expect(budget.budgetSlots).toBe(0);
    expect(budget.remainingPct).toBeNull();
    expect(budget.exhausted).toBe(false);
  });

  it('clamps hostile negative inputs', () => {
    const budget = computeErrorBudget(agg(MN_A, -5, -3), CONFIG);
    expect(budget.assignedSlots).toBe(0);
    expect(budget.missedSlots).toBe(0);
    expect(budget.exhausted).toBe(false);
  });
});

describe('computeBurnRate', () => {
  it('is 1.0 when errors arrive at exactly the allowed rate', () => {
    // 0.5% allowed; 5 missed of 1000 -> 0.5% -> burn 1.
    expect(computeBurnRate(agg(MN_A, 1000, 5), 99.5)).toBe(1);
  });

  it('scales linearly with the error rate', () => {
    expect(computeBurnRate(agg(MN_A, 1000, 50), 99.5)).toBe(10);
  });

  it('returns null when the window has no assigned slots', () => {
    expect(computeBurnRate(agg(MN_A, 0, 0), 99.5)).toBeNull();
    expect(computeBurnRate(null, 99.5)).toBeNull();
    expect(computeBurnRate(undefined, 99.5)).toBeNull();
  });

  it('returns null for a degenerate 100% target', () => {
    expect(allowedErrorRate(100)).toBe(0);
    expect(computeBurnRate(agg(MN_A, 1000, 5), 100)).toBeNull();
  });
});

describe('evaluateBurnRateSeverity (multi-window)', () => {
  it('pages critical only when both windows confirm the fast burn', () => {
    expect(evaluateBurnRateSeverity(12, 11, CONFIG)).toBe('critical');
    expect(evaluateBurnRateSeverity(10, 10, CONFIG)).toBe('critical');
  });

  it('filters a short-lived spike the long window does not confirm', () => {
    // Fast window screams but the 3d window says the budget is fine.
    expect(evaluateBurnRateSeverity(12, 1.5, CONFIG)).toBe('ok');
  });

  it('warns when both windows sit above the slow-burn threshold', () => {
    expect(evaluateBurnRateSeverity(3, 2.5, CONFIG)).toBe('warning');
    expect(evaluateBurnRateSeverity(12, 2.5, CONFIG)).toBe('warning');
  });

  it('is ok below the slow threshold or without data', () => {
    expect(evaluateBurnRateSeverity(1, 1.5, CONFIG)).toBe('ok');
    expect(evaluateBurnRateSeverity(null, null, CONFIG)).toBe('ok');
    expect(evaluateBurnRateSeverity(null, 5, CONFIG)).toBe('ok');
  });
});

describe('computeValidatorSlo', () => {
  it('combines budget, burn windows and severity for one validator', () => {
    const status = computeValidatorSlo(
      agg(MN_B, 14_400, 100), // 30d window
      agg(MN_B, 360, 20),     // ~6h fast window  -> burn ~11.1
      agg(MN_B, 4320, 60),    // ~3d slow window  -> burn ~2.78
      CONFIG,
    );
    expect(status.masternode).toBe(MN_B);
    expect(status.xdcAddress).toBe('xdc' + 'bb'.repeat(20));
    expect(status.budget.uptimePct).toBeCloseTo(99.31, 2);
    expect(status.burnRate.fast).toBeCloseTo(11.111, 2);
    expect(status.burnRate.slow).toBeCloseTo(2.778, 2);
    expect(status.burnRate.severity).toBe('warning');
  });

  it('handles validators absent from the burn windows', () => {
    const status = computeValidatorSlo(agg(MN_A, 14_400, 10), null, null, CONFIG);
    expect(status.burnRate.fast).toBeNull();
    expect(status.burnRate.slow).toBeNull();
    expect(status.burnRate.severity).toBe('ok');
  });
});

describe('alerting helpers', () => {
  it('builds a deterministic per-validator fingerprint', () => {
    expect(sloAlertFingerprint(MN_A)).toBe(`validator-slo-burn-${MN_A}`);
  });

  it('picks the worst severity across validators', () => {
    const ok = computeValidatorSlo(agg(MN_A, 1000, 0), null, null, CONFIG);
    const warn = computeValidatorSlo(agg(MN_B, 1000, 5), agg(MN_B, 100, 1), agg(MN_B, 300, 3), CONFIG);
    expect(worstSeverity([])).toBe('ok');
    expect(worstSeverity([ok])).toBe('ok');
    expect(worstSeverity([ok, warn])).toBe('warning');
  });
});
