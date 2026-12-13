import { describe, it, expect } from 'vitest';
import { LATEST_PRIVATE, NETWORK_UPGRADES, forkStatus, getNetworkSchedule, upgradeStatus } from '@/lib/network-upgrades';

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

  it('lists PQ QC signature pruning on chain 20250 at block 16,200', () => {
    const s = getNetworkSchedule(20250)!;
    expect(s.isDefault).toBeUndefined();
    expect(s.upgrades.find((u) => u.name === 'PQ QC signature pruning')).toMatchObject({ kind: 'xdc', block: 16_200, pq: true });
    expect(s.upgrades.find((u) => u.name.startsWith('PQ consensus'))?.block).toBe(3_150);
    expect(s.upgrades.find((u) => u.name.startsWith('PQ accounts'))?.block).toBe(1);
    expect(forkStatus(20250, 16_199)?.next?.name).toBe('PQ QC signature pruning');
    expect(forkStatus(20250, 16_200)?.active?.name).toBe('PQ QC signature pruning');
  });

  it('has unique upgrade names per network (they are React keys)', () => {
    for (const n of NETWORK_UPGRADES) {
      const names = n.upgrades.map((u) => u.name);
      expect(new Set(names).size).toBe(names.length);
    }
  });

  describe('latest private default profile (#1269)', () => {
    const at = (re: RegExp) => LATEST_PRIVATE.find((u) => re.test(u.name))!;

    it('puts no fork on a gap block (epoch 900, gap 450) and all forks within 2,700', () => {
      const blocks = LATEST_PRIVATE.map((u) => u.block as number);
      for (const gap of [450, 1_350, 2_250]) expect(blocks).not.toContain(gap);
      expect(Math.max(...blocks)).toBe(2_700);
    });

    it('keeps mainnet order and the V2 switch at the first epoch end', () => {
      const names = (list: { name: string }[]) => list.map((u) => u.name);
      const order = ['Homestead', 'Byzantium', 'TIPSigning', 'TIPRandomize', 'TIPIncreaseMasternodes',
        'XDPoS V2 switch', 'EIP-1559 fee market', 'Cancun', 'Prague', 'Osaka', 'Amsterdam'];
      const idx = (list: string[], n: string) => list.findIndex((x) => x.startsWith(n));
      const priv = names(LATEST_PRIVATE);
      const main = names(getNetworkSchedule(50)!.upgrades);
      const pos = (l: string[]) => order.map((n) => idx(l, n));
      for (const l of [priv, main]) expect(pos(l)).toEqual([...pos(l)].sort((a, b) => a - b));
      expect(at(/^XDPoS V2/).block).toBe(900);
      expect(at(/^Amsterdam/).block).toBe(1_750);
    });

    it('turns PQ precompiles on at 1,800 and hybrid PQ consensus at 2,700, tagged pq', () => {
      expect(at(/^PQ verify/)).toMatchObject({ block: 1_800, pq: true });
      expect(at(/^Hybrid PQ/)).toMatchObject({ block: 2_700, pq: true });
      expect(LATEST_PRIVATE.filter((u) => u.pq)).toHaveLength(2);
    });

    it('falls back to the default for unknown private chains, never for 50/51', () => {
      expect(getNetworkSchedule(777777)).toMatchObject({ chainId: 777777, label: 'Default: latest private', isDefault: true, upgrades: LATEST_PRIVATE });
      for (const id of [50, 51]) expect(getNetworkSchedule(id)?.isDefault).toBeUndefined();
      for (const id of [701522068, 708091750]) expect(getNetworkSchedule(id)).toBeUndefined(); // non-XDC chains
      expect(getNetworkSchedule(50)!.label).toBe('XDC Mainnet');
    });

    it('explicit entries win over the default; 5051 uses the profile as its own entry', () => {
      expect(getNetworkSchedule(2040)?.isDefault).toBeUndefined();
      expect(getNetworkSchedule(2030)!.upgrades).not.toBe(LATEST_PRIVATE);
      expect(getNetworkSchedule(5051)!.upgrades.filter((u) => u.pq).map((u) => u.block)).toEqual([1_801, 2_700]); // genesis pqBlock 1801; rest of the profile unchanged
      expect(getNetworkSchedule(5051)!.upgrades).toHaveLength(LATEST_PRIVATE.length);
      expect(getNetworkSchedule(5051)?.isDefault).toBeUndefined();
    });
  });
});
