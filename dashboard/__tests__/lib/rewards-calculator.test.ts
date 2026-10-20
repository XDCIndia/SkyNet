import { describe, it, expect } from 'vitest';
import { estimateRewards, REQUIRED_STAKE_XDC } from '@/lib/rewards-calculator';

const base = {
  stake: REQUIRED_STAKE_XDC,
  signingRate: 1,
  commissionPct: 0,
  epochReward: 1000, // across 100 masternodes -> 10 per node
  activeMasternodes: 100,
  epochsPerYear: 100,
  xdcUsd: 0.1,
};

describe('estimateRewards', () => {
  it('computes per-epoch, monthly, yearly XDC and USD', () => {
    const r = estimateRewards(base);
    expect(r.perEpochXdc).toBe(10);
    expect(r.yearlyXdc).toBe(1000);
    expect(r.monthlyXdc).toBeCloseTo(1000 / 12);
    expect(r.yearlyUsd).toBeCloseTo(100);
    expect(r.apyPct).toBeCloseTo(0.01);
  });
  it('zero stake yields zero and null APY', () => {
    const r = estimateRewards({ ...base, stake: 0 });
    expect(r.perEpochXdc).toBe(0);
    expect(r.apyPct).toBeNull();
  });
  it('100 percent commission yields zero', () => {
    expect(estimateRewards({ ...base, commissionPct: 100 }).yearlyXdc).toBe(0);
  });
  it('signing rate 0 yields zero, 1 yields full, out-of-range is clamped', () => {
    expect(estimateRewards({ ...base, signingRate: 0 }).perEpochXdc).toBe(0);
    expect(estimateRewards({ ...base, signingRate: 5 }).perEpochXdc).toBe(10);
    expect(estimateRewards({ ...base, commissionPct: -20 }).perEpochXdc).toBe(10);
  });
  it('null price gives null USD; zero masternodes gives zero', () => {
    expect(estimateRewards({ ...base, xdcUsd: null }).yearlyUsd).toBeNull();
    expect(estimateRewards({ ...base, activeMasternodes: 0 }).perEpochXdc).toBe(0);
  });
  it('rejects NaN', () => {
    expect(() => estimateRewards({ ...base, stake: NaN })).toThrow(/stake/);
  });
});
