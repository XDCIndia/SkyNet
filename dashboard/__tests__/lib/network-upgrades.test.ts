import { describe, it, expect } from 'vitest';
import { NETWORK_UPGRADES, forkStatus, getNetworkSchedule, upgradeStatus } from '@/lib/network-upgrades';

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

  it('lists the chain 20199 PQ devnet schedule (#1266)', () => {
    const s = getNetworkSchedule(20199);
    expect(s?.label).toBe('PQ Devnet 20199');
    const pq = s?.upgrades.find((u) => u.name.startsWith('PQ consensus'));
    expect(pq).toMatchObject({ kind: 'xdc', block: 3_150 });
    expect(s?.upgrades.find((u) => u.name === 'PQ key registry deployed')?.block).toBe(1_350);
    expect(s?.upgrades.find((u) => u.name === 'XDPoS V2 switch')?.block).toBe(2_700);
  });

  it('shows PQ consensus as the active fork on chain 20199 after the gap block', () => {
    const f = forkStatus(20199, 3_200);
    expect(f?.active?.name).toBe('PQ consensus (ML-DSA votes / QC / TC)');
    expect(f?.next).toMatchObject({ name: 'Cancun', block: 3_600 });
    expect(f?.amsterdamBlock).toBe(5_400);
    expect(forkStatus(20199, 3_149)?.next?.block).toBe(3_150);
  });

  it('has unique upgrade names per network (they are React keys)', () => {
    for (const n of NETWORK_UPGRADES) {
      const names = n.upgrades.map((u) => u.name);
      expect(new Set(names).size).toBe(names.length);
    }
  });
});
