import { describe, it, expect } from 'vitest';
import { NETWORK_UPGRADES, getNetworkSchedule, upgradeStatus } from '@/lib/network-upgrades';

describe('network upgrades', () => {
  it('derives status from the chain tip', () => {
    expect(upgradeStatus(null, 100)).toBe('not-scheduled');
    expect(upgradeStatus(50, null)).toBe('unknown');
    expect(upgradeStatus(50, 50)).toBe('active');
    expect(upgradeStatus(51, 50)).toBe('scheduled');
  });

  it('lists Amsterdam (Glamsterdam) on net2030 at block 50,400', () => {
    const ams = getNetworkSchedule(2030)?.upgrades.find((u) => u.name === 'Amsterdam');
    expect(ams).toMatchObject({ alias: 'Glamsterdam', block: 50_400 });
  });

  it('has unique upgrade names per network (they are React keys)', () => {
    for (const n of NETWORK_UPGRADES) {
      const names = n.upgrades.map((u) => u.name);
      expect(new Set(names).size).toBe(names.length);
    }
  });
});
