/**
 * Unit tests for the masternode lifecycle tracker + operator portfolio
 * rollup (Issue #743) — pure helpers only; DB functions are covered by the
 * degradation contract and exercised against a live database elsewhere.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  DEFAULT_UNBONDING_PERIOD_DAYS,
  computeUnbondingCountdown,
  computeUnlockAt,
  getUnbondingPeriodDays,
  rollupPortfolio,
  validateResignationInput,
  withCountdown,
  type PortfolioNodeInput,
  type UnbondingEntry,
} from '@/lib/masternode-lifecycle';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const ADDR_A = '0x1111111111111111111111111111111111111111';
const ADDR_B = '0x2222222222222222222222222222222222222222';

function makeEntry(overrides: Partial<UnbondingEntry> = {}): UnbondingEntry {
  const resignedAt = new Date('2026-07-01T00:00:00Z');
  const unlockAt = computeUnlockAt(resignedAt, DEFAULT_UNBONDING_PERIOD_DAYS);
  const now = new Date('2026-07-16T00:00:00Z');
  return {
    address: ADDR_A,
    owner: null,
    operatorSlug: 'acme',
    stakeWei: null,
    resignedAt: resignedAt.toISOString(),
    unlockAt: unlockAt.toISOString(),
    status: 'unbonding',
    withdrawnAt: null,
    countdown: computeUnbondingCountdown(resignedAt, unlockAt, now),
    ...overrides,
  };
}

describe('getUnbondingPeriodDays', () => {
  const original = process.env.UNBONDING_PERIOD_DAYS;
  beforeEach(() => {
    delete process.env.UNBONDING_PERIOD_DAYS;
  });
  afterEach(() => {
    if (original == null) delete process.env.UNBONDING_PERIOD_DAYS;
    else process.env.UNBONDING_PERIOD_DAYS = original;
  });

  it('defaults to 30 days', () => {
    expect(getUnbondingPeriodDays()).toBe(30);
  });

  it('honors a valid env override', () => {
    process.env.UNBONDING_PERIOD_DAYS = '14';
    expect(getUnbondingPeriodDays()).toBe(14);
  });

  it('rejects invalid env values', () => {
    for (const bad of ['0', '-5', 'abc', '9999']) {
      process.env.UNBONDING_PERIOD_DAYS = bad;
      expect(getUnbondingPeriodDays()).toBe(30);
    }
  });
});

describe('computeUnlockAt', () => {
  it('adds the unbonding period to the resignation time', () => {
    const resignedAt = new Date('2026-07-01T12:00:00Z');
    expect(computeUnlockAt(resignedAt, 30).toISOString()).toBe('2026-07-31T12:00:00.000Z');
  });
});

describe('computeUnbondingCountdown', () => {
  const resignedAt = new Date('2026-07-01T00:00:00Z');
  const unlockAt = computeUnlockAt(resignedAt, 30);

  it('counts down accurately mid-window', () => {
    const now = new Date(resignedAt.getTime() + 20 * MS_PER_DAY);
    const countdown = computeUnbondingCountdown(resignedAt, unlockAt, now);
    expect(countdown.state).toBe('unbonding');
    expect(countdown.remainingDays).toBe(10);
    expect(countdown.remainingMs).toBe(10 * MS_PER_DAY);
    expect(countdown.elapsedPct).toBeCloseTo(66.7, 1);
  });

  it('rounds partial days up', () => {
    const now = new Date(unlockAt.getTime() - MS_PER_DAY / 2);
    const countdown = computeUnbondingCountdown(resignedAt, unlockAt, now);
    expect(countdown.state).toBe('unbonding');
    expect(countdown.remainingDays).toBe(1);
  });

  it('is withdrawable exactly at unlock', () => {
    const countdown = computeUnbondingCountdown(resignedAt, unlockAt, unlockAt);
    expect(countdown.state).toBe('withdrawable');
    expect(countdown.remainingMs).toBe(0);
    expect(countdown.remainingDays).toBe(0);
    expect(countdown.elapsedPct).toBe(100);
  });

  it('stays withdrawable (not negative) past unlock', () => {
    const now = new Date(unlockAt.getTime() + 5 * MS_PER_DAY);
    const countdown = computeUnbondingCountdown(resignedAt, unlockAt, now);
    expect(countdown.state).toBe('withdrawable');
    expect(countdown.remainingMs).toBe(0);
  });

  it('withCountdown attaches the countdown to a record', () => {
    const entry = withCountdown(
      {
        address: ADDR_A,
        owner: null,
        operatorSlug: null,
        stakeWei: null,
        resignedAt: resignedAt.toISOString(),
        unlockAt: unlockAt.toISOString(),
        status: 'unbonding',
        withdrawnAt: null,
      },
      resignedAt,
    );
    expect(entry.countdown.state).toBe('unbonding');
    expect(entry.countdown.remainingDays).toBe(30);
  });
});

describe('validateResignationInput', () => {
  it('accepts a minimal valid input and defaults resignedAt to now', () => {
    const before = Date.now();
    const result = validateResignationInput({ address: ADDR_A.toUpperCase().replace('0X', '0x') });
    expect(result.valid).toBe(true);
    expect(result.value?.address).toBe(ADDR_A);
    expect(result.value?.owner).toBeNull();
    expect(result.value?.operatorSlug).toBeNull();
    expect(result.value!.resignedAt.getTime()).toBeGreaterThanOrEqual(before);
  });

  it('normalizes xdc-prefixed addresses', () => {
    const result = validateResignationInput({
      address: `xdc${ADDR_A.slice(2)}`,
      owner: ADDR_B,
      operator: 'Acme',
      resignedAt: '2026-07-01T00:00:00Z',
      stakeWei: '10000000000000000000000000',
    });
    expect(result.valid).toBe(true);
    expect(result.value?.address).toBe(ADDR_A);
    expect(result.value?.owner).toBe(ADDR_B);
    expect(result.value?.operatorSlug).toBe('acme');
    expect(result.value?.resignedAt.toISOString()).toBe('2026-07-01T00:00:00.000Z');
  });

  it('rejects a missing or malformed address', () => {
    expect(validateResignationInput({}).valid).toBe(false);
    expect(validateResignationInput({ address: 'not-an-address' }).valid).toBe(false);
    expect(validateResignationInput({ address: ADDR_A.slice(0, 10) }).valid).toBe(false);
  });

  it('rejects a malformed resignedAt and stakeWei', () => {
    expect(validateResignationInput({ address: ADDR_A, resignedAt: 'yesterday' }).valid).toBe(false);
    expect(validateResignationInput({ address: ADDR_A, stakeWei: '12.5' }).valid).toBe(false);
    expect(validateResignationInput({ address: ADDR_A, stakeWei: '-1' }).valid).toBe(false);
  });
});

describe('rollupPortfolio', () => {
  it('aggregates uptime, rewards, and alerts across nodes', () => {
    const nodes: PortfolioNodeInput[] = [
      {
        nodeKey: 'acme-1',
        coinbase: ADDR_A,
        uptimePercent: 99.5,
        totalRewardWei: '1000000000000000000',
        activeAlerts: 2,
        lifecycle: [],
      },
      {
        nodeKey: 'acme-2',
        coinbase: ADDR_B,
        uptimePercent: 97.5,
        totalRewardWei: '3000000000000000000',
        activeAlerts: 1,
        lifecycle: [makeEntry({ address: ADDR_B })],
      },
    ];
    const portfolio = rollupPortfolio('acme', nodes);
    expect(portfolio.nodeCount).toBe(2);
    expect(portfolio.avgUptimePercent).toBeCloseTo(98.5, 2);
    expect(portfolio.totalRewardWei).toBe('4000000000000000000');
    expect(portfolio.activeAlerts).toBe(3);
    expect(portfolio.unbondingCount).toBe(1);
    expect(portfolio.withdrawableCount).toBe(0);
  });

  it('counts entries whose window completed as withdrawable', () => {
    const resignedAt = new Date('2026-06-01T00:00:00Z');
    const unlockAt = computeUnlockAt(resignedAt, 30);
    const now = new Date('2026-07-16T00:00:00Z');
    const due = makeEntry({
      resignedAt: resignedAt.toISOString(),
      unlockAt: unlockAt.toISOString(),
      countdown: computeUnbondingCountdown(resignedAt, unlockAt, now),
    });
    expect(due.countdown.state).toBe('withdrawable');
    const portfolio = rollupPortfolio('acme', [
      { nodeKey: 'acme-1', coinbase: ADDR_A, uptimePercent: null, totalRewardWei: null, activeAlerts: null, lifecycle: [due] },
    ]);
    expect(portfolio.unbondingCount).toBe(0);
    expect(portfolio.withdrawableCount).toBe(1);
  });

  it('yields no unbonding entries for an operator with no resignations', () => {
    const portfolio = rollupPortfolio('acme', [
      { nodeKey: 'acme-1', coinbase: ADDR_A, uptimePercent: 100, totalRewardWei: '0', activeAlerts: 0, lifecycle: [] },
      { nodeKey: 'acme-2', coinbase: ADDR_B, uptimePercent: 100, totalRewardWei: '0', activeAlerts: 0, lifecycle: [] },
    ]);
    expect(portfolio.unbondingCount).toBe(0);
    expect(portfolio.withdrawableCount).toBe(0);
    expect(portfolio.nodes.every((n) => n.lifecycle.length === 0)).toBe(true);
  });

  it('handles an empty fleet and missing data sources', () => {
    const empty = rollupPortfolio('ghost', []);
    expect(empty.nodeCount).toBe(0);
    expect(empty.avgUptimePercent).toBeNull();
    expect(empty.totalRewardWei).toBeNull();
    expect(empty.activeAlerts).toBeNull();

    const partial = rollupPortfolio('acme', [
      { nodeKey: 'acme-1', coinbase: null, uptimePercent: null, totalRewardWei: null, activeAlerts: null, lifecycle: [] },
    ]);
    expect(partial.avgUptimePercent).toBeNull();
    expect(partial.totalRewardWei).toBeNull();
    expect(partial.activeAlerts).toBeNull();
  });
});
