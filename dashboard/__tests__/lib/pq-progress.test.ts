import { describe, expect, it } from 'vitest';
import { PQ_PROGRESS_CHAIN_IDS, STAGES, buildPqProgress } from '@/lib/pq-progress';
import { PQ_DECLARATIONS } from '@/lib/pq-declarations';
import { buildPqStatus, parseBeacon, parseElBlock } from '@/lib/pq-status';

const NOW = new Date('2026-12-08T12:00:00Z');
const hex = (n: number) => '0x' + 'ab'.repeat(n);
// Recorded shape of pq-devnet-2 (708091750): PQ consensus, classical transactions.
const devnet2 = buildPqStatus({
  chainId: 708091750, decl: PQ_DECLARATIONS[708091750], now: NOW,
  beacon: parseBeacon(
    { version: 'pq', data: { signature: hex(2404), message: { body: { attestations: [{ data: {} }], proof: hex(207756) } } } },
    { data: { validator: { pubkey: hex(32) } } }, { data: {} }),
  el: parseElBlock({ number: '0x448', transactions: [{ type: '0x2' }, { type: '0x3' }] }),
});
const tip = (lastBlockNumber: number, historicalPeriodMs: number | null = null) => ({ lastBlockNumber, historicalPeriodMs });
const chain = (p: ReturnType<typeof buildPqProgress>, id: number) => p.chains.find((c) => c.chainId === id)!;

describe('pq-progress', () => {
  it('lists every statically known chain once', () => {
    const p = buildPqProgress({ now: NOW });
    expect(p.chains.map((c) => c.chainId).sort()).toEqual([...PQ_PROGRESS_CHAIN_IDS].sort());
    for (const id of [50, 51, 5051, 20199, 708091750, 701522068]) expect(PQ_PROGRESS_CHAIN_IDS).toContain(id);
  });

  it('says "Not tracked" with no source when there is no evidence (no invented mainnet roadmap)', () => {
    const p = buildPqProgress({ now: NOW, tips: { 50: tip(99_000_000), 51: tip(84_000_000) } });
    for (const id of [50, 51, 20200]) {
      const c = chain(p, id);
      for (const cell of Object.values(c.cells)) {
        expect(cell).toMatchObject({ stage: 'Not tracked', rank: 0, source: { kind: 'none' } });
        expect(cell.detail).not.toBe('');
      }
      expect(c.hasEvidence).toBe(false);
    }
    // 20200 only has the default "latest private" profile: that is not evidence.
    expect(chain(p, 20200).cells.consensus.detail).toMatch(/default/);
    expect(p.milestones.some((m) => m.chainId === 20200)).toBe(false);
  });

  it('every staged cell carries a source and a detail', () => {
    const p = buildPqProgress({ now: NOW, statuses: { 708091750: devnet2 }, tips: { 5051: tip(5_800), 20199: tip(5_000) } });
    const staged = p.chains.flatMap((c) => Object.values(c.cells)).filter((c) => c.stage !== 'Not tracked');
    expect(staged.length).toBeGreaterThan(0);
    for (const c of staged) {
      expect(c.source.kind).not.toBe('none');
      expect(c.source.label).not.toBe('');
      expect(c.detail).not.toBe('');
    }
  });

  it('measured PQ consensus on a devnet = Devnet; measured classical transactions = Classical, not a ladder stage', () => {
    const c = chain(buildPqProgress({ now: NOW, statuses: { 708091750: devnet2 } }), 708091750);
    expect(c.cells.consensus).toMatchObject({ stage: 'Devnet', rank: 3, basis: 'Measured', source: { kind: 'measured', href: '/?net=708091750' } });
    expect(c.cells.consensus.detail).toMatch(/2,404 B.*32 B/);
    expect(c.cells.accounts).toMatchObject({ stage: 'Classical', rank: 0, source: { kind: 'measured' } });
    expect(c.cells.accounts.detail).toMatch(/0x2, 0x3/);
    expect(c.cells.network.stage).toBe('Not tracked');
    // Without the measurement the same chain is not tracked.
    expect(chain(buildPqProgress({ now: NOW }), 708091750).cells.consensus.stage).toBe('Not tracked');
  });

  it('chain 5051: schedule (#1269) gives Draft spec before the block and Devnet once the tip passes it', () => {
    const noTip = chain(buildPqProgress({ now: NOW }), 5051);
    expect(noTip.cells.apps).toMatchObject({ stage: 'Draft spec', source: { kind: 'schedule', issue: 1269, href: '/network/upgrades?net=5051' } });
    expect(noTip.cells.apps.detail).toMatch(/5,400/);
    expect(noTip.cells.consensus).toMatchObject({ stage: 'Draft spec' });
    expect(noTip.cells.consensus.detail).toMatch(/6,300/);

    const mid = chain(buildPqProgress({ now: NOW, tips: { 5051: tip(5_800) } }), 5051);
    expect(mid.cells.apps.stage).toBe('Devnet');
    expect(mid.cells.apps.detail).toMatch(/not measured/);
    expect(mid.cells.consensus.stage).toBe('Draft spec');
    expect(mid.next).toMatchObject({ title: 'Hybrid PQ consensus + WP v0.5 Stage 2', block: 6_300, status: 'upcoming' });
  });

  it('chain 5051: PQ verify precompiles are Apps, never Accounts (PQ Tracker method: Accounts needs a PQ account/tx type)', () => {
    const c = chain(buildPqProgress({ now: NOW, tips: { 5051: tip(12_599) } }), 5051);
    expect(c.cells.apps).toMatchObject({ stage: 'Devnet', basis: 'Block 5,400 passed' });
    expect(c.cells.apps.detail).toMatch(/precompile/i);
    expect(c.cells.accounts).toMatchObject({ stage: 'Not tracked', source: { kind: 'none' } });
    // execution_transactions is declared classical (ECDSA only): nothing scheduled, so no PQ plan item and Accounts stays untracked.
    expect(PQ_DECLARATIONS[5051]!.layers.execution_transactions).toMatchObject({ scheme: 'ecdsa' });
    expect(PQ_DECLARATIONS[5051]!.layers.execution_transactions!.scheduledAtBlock).toBeUndefined();
  });

  it('chain 20199: stage and milestones come from issue #1266', () => {
    const p = buildPqProgress({ now: NOW });
    const c = chain(p, 20199);
    expect(c.cells.consensus).toMatchObject({ stage: 'Draft spec', source: { kind: 'issue', issue: 1266 } });
    expect(c.cells.accounts.stage).toBe('Not tracked');
    expect(p.milestones.filter((m) => m.chainId === 20199).map((m) => m.block)).toEqual([1_350, 1_800, 3_150]);
    expect(chain(buildPqProgress({ now: NOW, tips: { 20199: tip(5_000) } }), 20199).cells.consensus.stage).toBe('Devnet');
  });

  it('computes the ETA from the tip and the observed block period; no tip = date not set', () => {
    // 500 blocks at 1 s -> 500 s after NOW.
    const m = buildPqProgress({ now: NOW, tips: { 5051: tip(5_800, 1_000) } }).milestones.find((x) => x.chainId === 5051 && x.block === 6_300)!;
    expect(m).toMatchObject({ status: 'upcoming', blocksRemaining: 500, etaSeconds: 500, etaAt: '2026-12-08T12:08:20.000Z', pq: true, type: 'Devnet target' });
    // Default 2 s period when the chain's own period is not measured.
    expect(buildPqProgress({ now: NOW, tips: { 5051: tip(5_800) } }).milestones.find((x) => x.chainId === 5051 && x.block === 6_300)!.etaSeconds).toBe(1_000);
    const unknown = buildPqProgress({ now: NOW }).milestones.find((x) => x.chainId === 5051 && x.block === 6_300)!;
    expect(unknown).toMatchObject({ status: 'tip-unknown', etaAt: null, etaSeconds: null });
    const reached = buildPqProgress({ now: NOW, tips: { 5051: tip(5_800) } }).milestones.find((x) => x.chainId === 5051 && x.block === 5_400)!;
    expect(reached).toMatchObject({ status: 'reached', etaAt: null });
  });

  it('orders milestones: dated by ETA, then undated by block, then reached', () => {
    const p = buildPqProgress({ now: NOW, tips: { 5051: tip(5_800), 20199: tip(5_000) } });
    const rank = { upcoming: 0, 'tip-unknown': 1, reached: 2 } as const;
    const ranks = p.milestones.map((m) => rank[m.status]);
    expect(ranks).toEqual([...ranks].sort());
    const etas = p.milestones.filter((m) => m.status === 'upcoming').map((m) => m.etaSeconds as number);
    expect(etas).toEqual([...etas].sort((a, b) => a - b));
    expect(etas.length).toBeGreaterThanOrEqual(2);
    // The nearest dated milestone is hybrid consensus on 5051 (500 blocks away).
    expect(p.milestones[0]).toMatchObject({ chainId: 5051, pq: true, blocksRemaining: 500 });
    expect(p.milestones.every((m) => m.source.kind !== 'none')).toBe(true);
  });

  it('counts the two levels and buckets every chain exactly once per level', () => {
    const p = buildPqProgress({ now: NOW, statuses: { 708091750: devnet2 } });
    expect(p.levels.map((l) => l.key)).toEqual(['accounts', 'consensus']);
    for (const l of p.levels) {
      expect(l.total).toBe(PQ_PROGRESS_CHAIN_IDS.length);
      expect(l.fullyPq).toBe(0);
      expect(l.buckets.map((b) => b.stage)).toEqual([...STAGES, 'Classical', 'Not tracked']);
      expect(l.buckets.reduce((s, b) => s + b.chains.length, 0)).toBe(l.total);
    }
    const consensus = p.levels[1]!;
    expect(consensus.measuredPq).toBe(1);
    expect(consensus.buckets.find((b) => b.stage === 'Devnet')!.chains.map((c) => c.chainId)).toEqual([708091750]);
    expect(p.levels[0]!.buckets.find((b) => b.stage === 'Classical')!.chains.map((c) => c.chainId)).toEqual([708091750]);
  });

  it('does not report PQ consensus on 177777 from its schedule: the chain went back to ECDSA', () => {
    const c = buildPqProgress({ chainIds: [177777], tips: { 177777: { lastBlockNumber: 87_010_400, historicalPeriodMs: 2_000 } } }).chains[0]!;
    expect(c.cells.consensus.stage).toBe('Not tracked');
    expect(c.next).toBeNull();
  });
});
