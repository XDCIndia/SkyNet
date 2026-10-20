import { describe, it, expect } from 'vitest';
import { computeValidatorHealth } from '@/lib/validator-health-scorecard';
import { computePercentiles, parseEpochsParam, percentileRank } from '@/lib/validator-percentiles';

describe('percentileRank', () => {
  it('returns null for empty and single-member sets', () => {
    expect(percentileRank(5, [])).toBeNull();
    expect(percentileRank(5, [5])).toBeNull();
  });
  it('ranks best/worst of a distinct set', () => {
    const pop = [1, 2, 3, 4];
    expect(percentileRank(4, pop)).toBe(87.5);
    expect(percentileRank(1, pop)).toBe(12.5);
  });
  it('gives ties the same mid-rank', () => {
    expect(percentileRank(2, [2, 2, 2, 2])).toBe(50);
  });
});

describe('computePercentiles', () => {
  const mk = (addr: string, assigned: number, sealed: number) =>
    computeValidatorHealth({
      masternode: addr,
      status: 'active',
      sealing: { assignedSlots: assigned, sealedSlots: sealed, missedSlots: assigned - sealed },
      penaltyEvents: 0,
      currentlyPenalized: false,
    });

  it('orders validators and leaves metrics null without sealing evidence', () => {
    const a = mk('0xa', 100, 100);
    const b = mk('0xb', 100, 50);
    const c = computeValidatorHealth({ masternode: '0xc', status: 'active', sealing: null, penaltyEvents: 0, currentlyPenalized: false });
    const sealing = new Map([
      ['0xa', { assignedSlots: 100, sealedSlots: 100, missedSlots: 0 }],
      ['0xb', { assignedSlots: 100, sealedSlots: 50, missedSlots: 50 }],
    ]);
    const p = computePercentiles([a, b, c], sealing);
    expect(p.get('0xa')!.signingRate!).toBeGreaterThan(p.get('0xb')!.signingRate!);
    expect(p.get('0xc')!.signingRate).toBeNull();
    expect(p.get('0xc')!.sealShare).toBeNull();
  });

  it('returns nulls for a single-member set', () => {
    const a = mk('0xa', 10, 10);
    const p = computePercentiles([a], new Map([['0xa', { assignedSlots: 10, sealedSlots: 10, missedSlots: 0 }]]));
    expect(p.get('0xa')).toEqual({ signingRate: null, sealShare: null, healthScore: null });
  });
});

describe('parseEpochsParam', () => {
  it('defaults to 10 and rejects invalid values', () => {
    expect(parseEpochsParam(null)).toBe(10);
    expect(parseEpochsParam('25')).toBe(25);
    expect(parseEpochsParam('0')).toBeNull();
    expect(parseEpochsParam('abc')).toBeNull();
    expect(parseEpochsParam('1.5')).toBeNull();
  });
});
