import { describe, it, expect } from 'vitest';
import { LATEST_PRIVATE, NETWORK_UPGRADES, forkStatus, getNetworkSchedule, upgradeStatus } from '@/lib/network-upgrades';

describe('network upgrades', () => {
  it('derives status from the chain tip', () => {
    expect(upgradeStatus(null, 100)).toBe('not-scheduled');
    expect(upgradeStatus(50, null)).toBe('unknown');
    expect(upgradeStatus(50, 50)).toBe('active');
    expect(upgradeStatus(51, 50)).toBe('scheduled');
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

    it('explicit entries win over the default; 5051 has its own reset schedule', () => {
      expect(getNetworkSchedule(20250)?.isDefault).toBeUndefined();
      expect(getNetworkSchedule(20250)!.upgrades).not.toBe(LATEST_PRIVATE);
      for (const id of [2030, 2040]) expect(getNetworkSchedule(id)?.isDefault).toBe(true); // retired: no dedicated schedule
      expect(getNetworkSchedule(5051)!.upgrades.filter((u) => u.pq).map((u) => u.block)).toEqual([5_400, 6_300, 7_200, 8_100, null]); // 20 Dec 2026 reset genesis
      expect(getNetworkSchedule(5051)!.upgrades.find((u) => u.name === 'Amsterdam')!.block).toBe(4_500);
      expect(getNetworkSchedule(5051)?.isDefault).toBeUndefined();
    });

    it('layered leanXMSS networks: registry at 450, V2 at 900, layered votes at 2,700, seals and pruning at 3,600', () => {
      for (const id of [20236, 20239]) {
        const s = getNetworkSchedule(id)!;
        expect(s.isDefault).toBeUndefined();
        expect(s.upgrades.find((u) => u.name === 'XDPoS V2 switch')!.block).toBe(900);
        expect(s.upgrades.filter((u) => u.pq).map((u) => u.block)).toEqual([450, 2_700, 3_600]);
        const blocks = s.upgrades.map((u) => u.block ?? Infinity);
        expect(blocks).toEqual([...blocks].sort((x, y) => x - y));
        expect(forkStatus(id, 2_699)!.next!.block).toBe(2_700);
        expect(forkStatus(id, 3_600)!.active!.block).toBe(3_600);
      }
    });

    it('Apothem shadow fork 177777: PQ on, then back to ECDSA, without touching Apothem', () => {
      const s = getNetworkSchedule(177777)!;
      expect(s.isDefault).toBeUndefined();
      expect(s.upgrades.filter((u) => u.pq).map((u) => u.block)).toEqual([
        86_991_750, 86_994_184, 86_994_900, 86_995_215, 87_009_750, 87_010_290,
      ]);
      const blocks = s.upgrades.map((u) => u.block ?? Infinity);
      expect(blocks).toEqual([...blocks].sort((x, y) => x - y));
      expect(forkStatus(177777, 87_009_749)!.active!.name).toMatch(/^PQ transactions/);
      expect(forkStatus(177777, 87_010_290)!.active!.name).toMatch(/^PQ revert: votes/);
      expect(getNetworkSchedule(51)!.label).toBe('XDC Apothem');
      expect(getNetworkSchedule(51)!.upgrades.some((u) => u.pq)).toBe(false);
    });
  });
});
