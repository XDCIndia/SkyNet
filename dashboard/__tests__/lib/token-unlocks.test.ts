/**
 * Issue #689: pure-function tests for the token unlock/vesting tracker.
 *
 * Covers amount parsing/formatting, the linear-accrual vesting math (TGE,
 * cliff, monthly/quarterly/once payouts), unlocked-vs-accrued semantics
 * (before the cliff nothing beyond TGE is released), timeline merging and
 * per-token summaries. DB access stays in the API routes and is not tested
 * here.
 */

import { describe, it, expect } from 'vitest';
import {
  tokenToRaw,
  formatTokenAmount,
  vestedFraction,
  computeUnlockEvents,
  unlockedAmountAt,
  buildTimeline,
  summarizeByToken,
  rowToSchedule,
  type VestingSchedule,
} from '@/lib/token-unlocks';

function makeSchedule(overrides: Partial<VestingSchedule> = {}): VestingSchedule {
  return {
    id: 1,
    tokenSymbol: 'XDC',
    label: 'Team allocation',
    chainId: 50,
    decimals: 18,
    totalAmount: tokenToRaw('1200', 18)!,
    tgeAmount: '0',
    startAt: '2026-01-01T00:00:00.000Z',
    cliffAt: null,
    endAt: '2027-01-01T00:00:00.000Z',
    interval: 'monthly',
    notes: null,
    isActive: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

// ─── tokenToRaw ───────────────────────────────────────────────────────────────

describe('tokenToRaw', () => {
  it('scales whole-token amounts by the decimals', () => {
    expect(tokenToRaw('1', 18)).toBe('1000000000000000000');
    expect(tokenToRaw('1234.5', 18)).toBe('1234500000000000000000');
    expect(tokenToRaw('0.000001', 6)).toBe('1');
    expect(tokenToRaw('42', 0)).toBe('42');
  });

  it('rejects malformed, negative and over-precise amounts', () => {
    expect(tokenToRaw('abc', 18)).toBeNull();
    expect(tokenToRaw('-1', 18)).toBeNull();
    expect(tokenToRaw('1.', 18)).toBeNull();
    expect(tokenToRaw('.5', 18)).toBeNull();
    expect(tokenToRaw('1.5', 0)).toBeNull();
    expect(tokenToRaw('0.0000001', 6)).toBeNull();
    expect(tokenToRaw('1', -1)).toBeNull();
    expect(tokenToRaw('1', 37)).toBeNull();
  });
});

// ─── formatTokenAmount ────────────────────────────────────────────────────────

describe('formatTokenAmount', () => {
  it('formats raw units with separators and trims fractional zeros', () => {
    expect(formatTokenAmount('1234500000000000000000', 18)).toBe('1,234.5');
    expect(formatTokenAmount('1000000000000000000', 18)).toBe('1');
    expect(formatTokenAmount('1500000', 6)).toBe('1.5');
    expect(formatTokenAmount('42', 0)).toBe('42');
  });

  it('never throws on bad input', () => {
    expect(formatTokenAmount('not-a-number', 18)).toBe('—');
  });
});

// ─── vestedFraction ───────────────────────────────────────────────────────────

describe('vestedFraction', () => {
  const start = Date.parse('2026-01-01T00:00:00Z');
  const end = Date.parse('2027-01-01T00:00:00Z');

  it('is clamped to [0, 1]', () => {
    expect(vestedFraction(start, end, start - 1).numerator).toBe(0n);
    expect(vestedFraction(start, end, end + 1)).toEqual({ numerator: 1n, denominator: 1n });
  });

  it('is linear in between', () => {
    const mid = start + (end - start) / 2;
    const { numerator, denominator } = vestedFraction(start, end, mid);
    // 0.5 within integer truncation of the millisecond math
    expect(Number(numerator) / Number(denominator)).toBeCloseTo(0.5, 6);
  });

  it('handles a degenerate window', () => {
    expect(vestedFraction(start, start, start - 1).numerator).toBe(0n);
    expect(vestedFraction(start, start, start)).toEqual({ numerator: 1n, denominator: 1n });
  });
});

// ─── computeUnlockEvents ──────────────────────────────────────────────────────

describe('computeUnlockEvents', () => {
  it('emits a TGE event at start plus vest events that sum to the total', () => {
    const schedule = makeSchedule({ tgeAmount: tokenToRaw('200', 18)! });
    const events = computeUnlockEvents(schedule);

    expect(events[0]).toMatchObject({ kind: 'tge', unlockAt: schedule.startAt, amount: schedule.tgeAmount });

    const sum = events.reduce((acc, e) => acc + BigInt(e.amount), 0n);
    expect(sum.toString(10)).toBe(schedule.totalAmount);
    // monthly over a year → TGE + 12 monthly events (last one at end_at)
    expect(events.filter((e) => e.kind === 'vest')).toHaveLength(12);
    // strictly ascending
    for (let i = 1; i < events.length; i++) {
      expect(Date.parse(events[i]!.unlockAt)).toBeGreaterThan(Date.parse(events[i - 1]!.unlockAt));
    }
  });

  it("'once' releases the whole remainder at end_at", () => {
    const schedule = makeSchedule({ interval: 'once', tgeAmount: tokenToRaw('100', 18)! });
    const events = computeUnlockEvents(schedule);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ kind: 'vest', unlockAt: schedule.endAt });
    expect(BigInt(events[1]!.amount)).toBe(BigInt(schedule.totalAmount) - BigInt(schedule.tgeAmount));
  });

  it('delays payouts until the cliff, then catches up the accrued amount', () => {
    const cliffAt = '2026-07-01T00:00:00.000Z';
    const schedule = makeSchedule({ cliffAt });
    const events = computeUnlockEvents(schedule);

    expect(events[0]).toMatchObject({ kind: 'cliff', unlockAt: cliffAt });
    // nothing before the cliff
    expect(events.every((e) => Date.parse(e.unlockAt) >= Date.parse(cliffAt))).toBe(true);
    // the cliff event carries ~half the yearly accrual (Jan→Jul)
    const total = BigInt(schedule.totalAmount);
    const cliffAmount = BigInt(events[0]!.amount);
    expect(cliffAmount).toBeGreaterThan(total / 3n);
    expect(cliffAmount).toBeLessThan(total * 2n / 3n);
    // events still sum to the total
    expect(events.reduce((acc, e) => acc + BigInt(e.amount), 0n).toString(10)).toBe(schedule.totalAmount);
  });

  it('emits quarterly steps for quarterly schedules', () => {
    const schedule = makeSchedule({ interval: 'quarterly' });
    const events = computeUnlockEvents(schedule);
    expect(events).toHaveLength(4);
    // roughly equal quarters
    const total = BigInt(schedule.totalAmount);
    for (const e of events) {
      const amount = BigInt(e.amount);
      expect(amount).toBeGreaterThan(total / 5n);
      expect(amount).toBeLessThan(total / 3n);
    }
  });

  it('returns no events for invalid schedules', () => {
    expect(computeUnlockEvents(makeSchedule({ totalAmount: '0' }))).toEqual([]);
    expect(computeUnlockEvents(makeSchedule({ tgeAmount: '5', totalAmount: '1' }))).toEqual([]);
    expect(computeUnlockEvents(makeSchedule({ startAt: 'not-a-date' }))).toEqual([]);
  });

  it('returns only the TGE event when everything unlocks at start', () => {
    const schedule = makeSchedule({ tgeAmount: makeSchedule().totalAmount });
    const events = computeUnlockEvents(schedule);
    expect(events).toHaveLength(1);
    expect(events[0]!.kind).toBe('tge');
  });
});

// ─── unlockedAmountAt ─────────────────────────────────────────────────────────

describe('unlockedAmountAt', () => {
  const start = Date.parse('2026-01-01T00:00:00Z');
  const end = Date.parse('2027-01-01T00:00:00Z');

  it('releases nothing beyond TGE before the cliff', () => {
    const schedule = makeSchedule({
      tgeAmount: tokenToRaw('200', 18)!,
      cliffAt: '2026-07-01T00:00:00.000Z',
    });
    expect(unlockedAmountAt(schedule, Date.parse('2026-03-01T00:00:00Z'))).toBe(schedule.tgeAmount);
  });

  it('releases nothing (not even TGE) before start', () => {
    const schedule = makeSchedule({ tgeAmount: tokenToRaw('200', 18)! });
    expect(unlockedAmountAt(schedule, start - 1)).toBe('0');
  });

  it('releases everything at/after end', () => {
    const schedule = makeSchedule({ tgeAmount: tokenToRaw('200', 18)! });
    expect(unlockedAmountAt(schedule, end)).toBe(schedule.totalAmount);
    expect(unlockedAmountAt(schedule, end + 86_400_000)).toBe(schedule.totalAmount);
  });

  it('grows stepwise between start and end', () => {
    const schedule = makeSchedule();
    const march = BigInt(unlockedAmountAt(schedule, Date.parse('2026-03-15T00:00:00Z')));
    const june = BigInt(unlockedAmountAt(schedule, Date.parse('2026-06-15T00:00:00Z')));
    const total = BigInt(schedule.totalAmount);
    expect(march).toBeGreaterThan(0n);
    expect(june).toBeGreaterThan(march);
    expect(june).toBeLessThan(total);
  });
});

// ─── buildTimeline / summarizeByToken ─────────────────────────────────────────

describe('buildTimeline', () => {
  it('merges schedules into one ascending timeline', () => {
    const a = makeSchedule({ id: 1, tokenSymbol: 'XDC', label: 'A' });
    const b = makeSchedule({
      id: 2,
      tokenSymbol: 'PLI',
      label: 'B',
      startAt: '2026-06-01T00:00:00.000Z',
      endAt: '2027-06-01T00:00:00.000Z',
    });
    const timeline = buildTimeline([b, a]);
    expect(timeline.length).toBeGreaterThan(0);
    for (let i = 1; i < timeline.length; i++) {
      expect(Date.parse(timeline[i]!.unlockAt)).toBeGreaterThanOrEqual(Date.parse(timeline[i - 1]!.unlockAt));
    }
    expect(new Set(timeline.map((e) => e.scheduleId))).toEqual(new Set([1, 2]));
  });
});

describe('summarizeByToken', () => {
  it('totals per token with the next upcoming unlock', () => {
    const now = Date.parse('2026-04-01T00:00:00Z');
    const schedule = makeSchedule({ tgeAmount: tokenToRaw('200', 18)! });
    const [summary] = summarizeByToken([schedule], now);
    expect(summary).toBeDefined();
    expect(summary!.tokenSymbol).toBe('XDC');
    expect(summary!.totalAmount).toBe(schedule.totalAmount);

    const unlocked = BigInt(summary!.unlockedAmount);
    const locked = BigInt(summary!.lockedAmount);
    expect(unlocked + locked).toBe(BigInt(schedule.totalAmount));
    expect(unlocked).toBeGreaterThanOrEqual(BigInt(schedule.tgeAmount));

    expect(summary!.nextUnlockAt).not.toBeNull();
    expect(Date.parse(summary!.nextUnlockAt!)).toBeGreaterThan(now);
    expect(summary!.nextUnlockAmount).not.toBeNull();
  });

  it('reports no next unlock once fully vested', () => {
    const schedule = makeSchedule();
    const [summary] = summarizeByToken([schedule], Date.parse('2028-01-01T00:00:00Z'));
    expect(summary!.nextUnlockAt).toBeNull();
    expect(summary!.unlockedAmount).toBe(schedule.totalAmount);
    expect(summary!.lockedAmount).toBe('0');
  });

  it('keeps tokens in separate buckets, sorted by symbol', () => {
    const now = Date.parse('2026-04-01T00:00:00Z');
    const a = makeSchedule({ id: 1, tokenSymbol: 'XDC' });
    const b = makeSchedule({ id: 2, tokenSymbol: 'PLI' });
    const summary = summarizeByToken([a, b], now);
    expect(summary.map((s) => s.tokenSymbol)).toEqual(['PLI', 'XDC']);
  });
});

// ─── rowToSchedule ────────────────────────────────────────────────────────────

describe('rowToSchedule', () => {
  it('maps a DB row, normalizing amounts and dates', () => {
    const row = {
      id: 7,
      token_symbol: 'XDC',
      label: 'Ecosystem fund',
      chain_id: 50,
      decimals: 18,
      total_amount: '12000000000000000000000',
      tge_amount: '0',
      start_at: new Date('2026-01-01T00:00:00Z'),
      cliff_at: null,
      end_at: new Date('2027-01-01T00:00:00Z'),
      interval: 'monthly',
      notes: null,
      is_active: true,
      created_at: new Date('2026-01-01T00:00:00Z'),
      updated_at: new Date('2026-01-01T00:00:00Z'),
    };
    const schedule = rowToSchedule(row);
    expect(schedule.id).toBe(7);
    expect(schedule.totalAmount).toBe('12000000000000000000000');
    expect(schedule.startAt).toBe('2026-01-01T00:00:00.000Z');
    expect(schedule.cliffAt).toBeNull();
    expect(schedule.interval).toBe('monthly');
  });

  it('falls back to monthly for an unknown interval', () => {
    const schedule = rowToSchedule({
      ...{},
      id: 1, token_symbol: 'XDC', label: 'x', chain_id: 50, decimals: 18,
      total_amount: '1', tge_amount: '0',
      start_at: '2026-01-01T00:00:00Z', cliff_at: null, end_at: '2027-01-01T00:00:00Z',
      interval: 'weekly', notes: null, is_active: true,
      created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    });
    expect(schedule.interval).toBe('monthly');
  });
});
