/**
 * Tests for lib/fleet-verdict.ts — #925 step 2 (fleet verdict line +
 * attention list). Fixtures reuse `evaluateNode`/`ChainVerdictContext`
 * exactly as lib/stats-underperformance.ts's own tests build them (chains
 * 5151/34093/20931/20250 shapes) rather than hand-building the NodeVerdict
 * union, so a verdict fixture here is guaranteed to be one `evaluateNode`
 * could actually produce.
 */
import { describe, it, expect } from 'vitest';
import {
  summariseChainLiveness,
  buildFleetVerdict,
  fleetVerdictLevelWord,
  buildAttentionList,
  groupAttentionEntries,
  groupUnmeasuredNodeReasons,
  notEvaluableChainLabels,
  type FleetChainEntry,
  type FleetNodeEntry,
} from '@/lib/fleet-verdict';
import { evaluateNode, summariseFleet, type ChainVerdictContext, type NodeVerdict } from '@/lib/stats-underperformance';
import { measuredValue, unmeasured } from '@/lib/measured-contract';

function liveChain(overrides: Partial<ChainVerdictContext> = {}): ChainVerdictContext {
  return { liveness: 'live', tip: measuredValue(202480), periodMs: 2006, ...overrides };
}

const noBaseline = { current: null, baseline: null, bucketCount: 0 };
const goodBaseline = { current: 1.0, baseline: 1.0, bucketCount: 20 };

// ===========================================================================
// summariseChainLiveness
// ===========================================================================
describe('summariseChainLiveness', () => {
  it('counts all three states, never collapsing unknown into live', () => {
    const s = summariseChainLiveness([
      { liveness: 'live' },
      { liveness: 'live' },
      { liveness: 'stalled' },
      { liveness: 'unknown' },
    ]);
    expect(s).toEqual({ total: 4, live: 2, stalled: 1, unknown: 1 });
  });

  it('is all-zero for an empty fleet', () => {
    expect(summariseChainLiveness([])).toEqual({ total: 0, live: 0, stalled: 0, unknown: 0 });
  });
});

// ===========================================================================
// buildFleetVerdict — the non-negotiable: all-clear must be earned
// ===========================================================================
describe('buildFleetVerdict', () => {
  it('is all-clear ONLY when every chain is live and every node is at-head', () => {
    const chains = summariseChainLiveness([{ liveness: 'live' }, { liveness: 'live' }]);
    const nodes = summariseFleet([
      { state: 'at-head', score: 100, components: {} as never },
      { state: 'at-head', score: 100, components: {} as never },
    ]);
    const v = buildFleetVerdict(chains, nodes);
    expect(v.level).toBe('all-clear');
    expect(v.sentence).toBe('All clear — 2 chains reporting · 2 of 2 nodes at head.');
  });

  it('never rounds up to all-clear when chains are unmeasured — "9 of 11 healthy, 2 not evaluable" shape', () => {
    const chains = summariseChainLiveness([
      { liveness: 'live' },
      { liveness: 'live' },
      { liveness: 'unknown' },
    ]);
    const nodes = summariseFleet([{ state: 'at-head', score: 100, components: {} as never }]);
    const v = buildFleetVerdict(chains, nodes);
    expect(v.level).toBe('incomplete');
    expect(v.sentence).toContain('1 chain not evaluable');
    expect(v.sentence).not.toMatch(/all clear/i);
  });

  it('never rounds up to all-clear when nodes are unmeasured (no baseline yet)', () => {
    const chains = summariseChainLiveness([{ liveness: 'live' }]);
    const nodes = summariseFleet([
      { state: 'at-head', score: 100, components: {} as never },
      { state: 'unmeasured', reason: 'not enough history' },
    ]);
    const v = buildFleetVerdict(chains, nodes);
    expect(v.level).toBe('incomplete');
    expect(v.sentence).toMatch(/1 unmeasured/);
  });

  it('reaches attention for a genuinely bad fleet — chain 5151 stalled + 34093 validator shape, regardless of unmeasured count', () => {
    const chains = summariseChainLiveness([
      { liveness: 'stalled' }, // 5151
      { liveness: 'live' }, // 34093
      { liveness: 'unknown' }, // some third chain never wired
    ]);
    const nodes = summariseFleet([
      { state: 'failing', score: 20, components: {} as never }, // the frozen validator
      { state: 'at-head', score: 100, components: {} as never },
      { state: 'unmeasured', reason: 'chain stalled' }, // one of 5151's 12 nodes
    ]);
    const v = buildFleetVerdict(chains, nodes);
    expect(v.level).toBe('attention'); // MUST NOT be swallowed by the unmeasured/unknown counts
    expect(v.sentence).toContain('1 STALLED');
    expect(v.sentence).toContain('1 node failing');
    expect(v.sentence).toMatch(/\(1 unmeasured\)/);
  });

  it('production-shaped example matches the design mockup\'s sentence structure', () => {
    const chains = summariseChainLiveness(Array.from({ length: 11 }, (_, i) => ({ liveness: i === 0 ? 'stalled' as const : 'live' as const })));
    const nodes = { atHead: 74, syncing: 0, degraded: 0, failing: 1, offline: 1, unmeasured: 4, total: 80 };
    const v = buildFleetVerdict(chains, nodes);
    expect(v.level).toBe('attention');
    expect(v.sentence).toBe(
      '11 chains reporting · 1 STALLED · 1 node failing · 74 of 80 nodes at head (4 unmeasured · 1 offline).'
    );
  });

  it('reports "no chains reporting" rather than a divide-by-zero or a false all-clear for an empty fleet', () => {
    const v = buildFleetVerdict(summariseChainLiveness([]), summariseFleet([]));
    expect(v.level).toBe('incomplete');
    expect(v.sentence).toMatch(/no chains reporting/i);
  });
});

describe('fleetVerdictLevelWord', () => {
  it('is a distinct, colour-independent word for each level', () => {
    expect(fleetVerdictLevelWord('attention')).toBe('ATTENTION NEEDED');
    expect(fleetVerdictLevelWord('incomplete')).toBe('NOT FULLY MEASURED');
    expect(fleetVerdictLevelWord('all-clear')).toBe('ALL CLEAR');
  });
});

// ===========================================================================
// buildAttentionList
// ===========================================================================
describe('buildAttentionList', () => {
  it('is empty for a fully healthy fleet — the deliberate all-clear case', () => {
    const chains: FleetChainEntry[] = [
      { chainId: 20931, chainLabel: 'XDC Network 20931', liveness: 'live', activeNodeCount: 11 },
    ];
    const nodes: FleetNodeEntry[] = [
      {
        chainId: 20931,
        chainLabel: 'XDC Network 20931',
        nodeName: 'node-1',
        clientType: 'geth',
        verdict: evaluateNode(
          { blockNumber: 202480, active: true, coverage: goodBaseline, propagation: goodBaseline },
          liveChain()
        ),
      },
    ];
    expect(buildAttentionList(chains, nodes)).toEqual([]);
  });

  it('lists a stalled chain — 5151 shape (~41h stale tip, 12 nodes still reporting)', () => {
    const chains: FleetChainEntry[] = [
      {
        chainId: 5151,
        chainLabel: 'XDC Devnet (5151)',
        liveness: 'stalled',
        livenessReason: 'chain tip has not advanced in over an hour — node lag cannot be evaluated against a stalled reference (last block 41h ago)',
        activeNodeCount: 12,
        tipAge: measuredValue({ blockNumber: 329306, blockTs: '2026-07-29T10:58:45Z', ageMs: 41 * 3_600_000 }),
      },
    ];
    const entries = buildAttentionList(chains, []);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.kind).toBe('chain-stalled');
    expect(entries[0]!.headline).toContain('STALLED');
    expect(entries[0]!.detail).toMatch(/last block 41h ago/);
    expect(entries[0]!.detail).toMatch(/12 nodes still report it/);
  });

  it('falls back to the Gate-0 reason (no fabricated age) while the dedicated tip-age fetch has not resolved', () => {
    const chains: FleetChainEntry[] = [
      {
        chainId: 5151,
        chainLabel: 'XDC Devnet (5151)',
        liveness: 'stalled',
        livenessReason: 'chain tip has not advanced in over an hour — node lag cannot be evaluated against a stalled reference',
        activeNodeCount: 12,
        tipAge: null,
      },
    ];
    const entries = buildAttentionList(chains, []);
    expect(entries[0]!.detail).toMatch(/has not advanced in over an hour/);
    expect(entries[0]!.detail).toMatch(/tip age still loading/);
  });

  it('lists a failing node — the 34093 frozen-validator shape (>160k blocks behind, heartbeating)', () => {
    const chain = liveChain({ tip: measuredValue(205469), periodMs: 2003 });
    const verdict = evaluateNode(
      { blockNumber: 41671, active: true, coverage: noBaseline, propagation: noBaseline },
      chain
    );
    expect(verdict.state).toBe('failing');
    const nodes: FleetNodeEntry[] = [
      {
        chainId: 34093,
        chainLabel: 'Net 34093',
        nodeName: 'xdclabs-v12-xone-prod-validator-0xcd0775',
        clientType: 'xOne',
        verdict,
      },
    ];
    const entries = buildAttentionList([], nodes);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.kind).toBe('node-failing');
    expect(entries[0]!.headline).toContain('FAILING');
    expect(entries[0]!.headline).toContain('xdclabs-v12-xone-prod-validator-0xcd0775');
    expect(entries[0]!.detail).toMatch(/163,798 blocks behind tip/);
    // #954 R1: no advancement data was supplied for this fixture, so the
    // honest fallback ("not measured") renders — never the blanket, now-
    // falsified "not importing" claim.
    expect(entries[0]!.detail).toMatch(/block-height advancement over the sample window was not measured/);
    expect(entries[0]!.detail).not.toMatch(/reporting to ethstats but not importing/);
  });

  it('lists an offline node without fabricating a last-seen time it does not have', () => {
    const nodes: FleetNodeEntry[] = [
      {
        chainId: 51,
        chainLabel: 'XDC Apothem 51',
        nodeName: 'apothem-follower-3',
        clientType: 'besu',
        verdict: { state: 'offline', reason: 'node has not reported within the freshness window (is_active = false)' },
      },
    ];
    const entries = buildAttentionList([], nodes);
    expect(entries[0]!.kind).toBe('node-offline');
    expect(entries[0]!.detail).toMatch(/Not reporting within the fleet's 5-minute active window/);
    expect(entries[0]!.detail).not.toMatch(/last heard/); // no fabricated timestamp
  });

  it('lists a degraded node, distinct wording and severity from failing', () => {
    const chain = liveChain();
    const verdict = evaluateNode(
      { blockNumber: 202480, active: true, coverage: { current: 0.3, baseline: 1.0, bucketCount: 20 }, propagation: noBaseline },
      chain
    );
    expect(verdict.state).toBe('degraded');
    const entries = buildAttentionList([], [
      { chainId: 20931, chainLabel: 'Net 20931', nodeName: 'node-degraded-1', clientType: 'reth', verdict },
    ]);
    expect(entries[0]!.kind).toBe('node-degraded');
    expect(entries[0]!.severity).toBe('warning');
    expect(entries[0]!.headline).toContain('DEGRADED');
  });

  it('never lists at-head or unmeasured nodes — those are counted in the verdict sentence, not listed', () => {
    const chain = liveChain();
    const atHead = evaluateNode({ blockNumber: 202480, active: true, coverage: goodBaseline, propagation: goodBaseline }, chain);
    const stalledChainCtx: ChainVerdictContext = { liveness: 'stalled', livenessReason: 'x', tip: unmeasured('no tip'), periodMs: null };
    const unmeasuredNode = evaluateNode({ blockNumber: 1, active: true, coverage: noBaseline, propagation: noBaseline }, stalledChainCtx);
    expect(atHead.state).toBe('at-head');
    expect(unmeasuredNode.state).toBe('unmeasured');
    const entries = buildAttentionList([], [
      { chainId: 1, chainLabel: 'a', nodeName: 'n1', clientType: null, verdict: atHead },
      { chainId: 1, chainLabel: 'a', nodeName: 'n2', clientType: null, verdict: unmeasuredNode },
    ]);
    expect(entries).toEqual([]);
  });

  it('sorts stalled chains before failing nodes before offline before degraded', () => {
    const chains: FleetChainEntry[] = [
      { chainId: 5151, chainLabel: 'Devnet 5151', liveness: 'stalled', activeNodeCount: 12, tipAge: null },
    ];
    const chain = liveChain();
    // Deliberately NOT blockNumber: 0. Since #927, a reported height of 0 is
    // treated as "no height reported" (ethstats sends 0 for that) and yields
    // `unmeasured`, not `failing` — so a 0 here would silently stop exercising
    // the failing branch and this ordering assertion would pass for the wrong
    // reason. A genuinely far-behind height keeps the alarm reachable.
    const failing = evaluateNode({ blockNumber: 100_000, active: true, coverage: noBaseline, propagation: noBaseline }, chain);
    const degraded = evaluateNode(
      { blockNumber: 202480, active: true, coverage: { current: 0.3, baseline: 1.0, bucketCount: 20 }, propagation: noBaseline },
      chain
    );
    const nodes: FleetNodeEntry[] = [
      { chainId: 2, chainLabel: 'b', nodeName: 'degraded-node', clientType: null, verdict: degraded },
      { chainId: 2, chainLabel: 'b', nodeName: 'offline-node', clientType: null, verdict: { state: 'offline', reason: 'x' } },
      { chainId: 2, chainLabel: 'b', nodeName: 'failing-node', clientType: null, verdict: failing },
    ];
    const entries = buildAttentionList(chains, nodes);
    expect(entries.map((e) => e.kind)).toEqual(['chain-stalled', 'node-failing', 'node-offline', 'node-degraded']);
  });

  // =========================================================================
  // #933 — "genuine badness must stay reachable": a mainnet-shaped node
  // ~32.19M blocks behind (tip 105,570,561, node at 73,383,236 — the exact
  // figures a live capture found) must surface here whenever the data
  // supports the verdict. Paired with the next test, which reproduces the
  // one condition under which it does NOT (the chain's tip itself being
  // unmeasured) — proving that gap is a data-availability question, not a
  // defect in evaluateNode/buildAttentionList themselves.
  // =========================================================================
  it('#933: a catastrophically-behind mainnet-shaped node reaches failing and IS listed whenever its chain tip is measured', () => {
    const chain = liveChain({ tip: measuredValue(105_570_561), periodMs: 2000 });
    const verdict = evaluateNode(
      { blockNumber: 73_383_236, active: true, coverage: noBaseline, propagation: noBaseline },
      chain
    );
    expect(verdict.state).toBe('failing');
    const entries = buildAttentionList([], [
      { chainId: 50, chainLabel: 'XDC Mainnet', nodeName: 'geth-mainnet-167.235.13.x', clientType: 'geth', verdict },
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.kind).toBe('node-failing');
    expect(entries[0]!.headline).toContain('geth-mainnet-167.235.13.x');
    expect(entries[0]!.detail).toMatch(/32,187,325 blocks behind tip/);
  });

  it('#933: the SAME node reads unmeasured (not listed, but never fabricated as healthy) the instant the chain tip itself is unmeasured — reproduces the exact reported gap, not a bug in this function', () => {
    // blocks.recent[chainId] transiently empty on this render even though
    // Gate 0 (a DIFFERENT WS channel, `nodes`) still reads the chain live —
    // see lib/stats-underperformance.ts buildChainVerdictContext's #933 doc
    // comment for why the two can disagree, and its own fallbackBlocksTip
    // fix for closing this gap upstream of evaluateNode.
    const chainWithNoTip: ChainVerdictContext = {
      liveness: 'live',
      tip: unmeasured('no stats_blocks rows for this chain to derive a tip from — v_stats_network.best_block must not stand in'),
      periodMs: 2000,
    };
    const verdict = evaluateNode(
      { blockNumber: 73_383_236, active: true, coverage: noBaseline, propagation: noBaseline },
      chainWithNoTip
    );
    expect(verdict.state).toBe('unmeasured');
    const entries = buildAttentionList([], [
      { chainId: 50, chainLabel: 'XDC Mainnet', nodeName: 'geth-mainnet-167.235.13.x', clientType: 'geth', verdict },
    ]);
    // Correctly absent from the exceptions list (unmeasured is honest, not
    // "attention") — the fix is upstream (feed evaluateNode a real tip via
    // the fallback), not a change to buildAttentionList's own filtering.
    expect(entries).toEqual([]);
  });
});

// ===========================================================================
// #955 R4 — groupAttentionEntries: chain × cause grouping, every node
// reachable, stable ordering that doesn't depend on live counts.
// ===========================================================================
describe('groupAttentionEntries', () => {
  function frozenApothemNode(name: string): FleetNodeEntry {
    const chain = liveChain({ tip: measuredValue(84_948_001), periodMs: 2172.1 });
    const verdict = evaluateNode(
      {
        blockNumber: 9_301_074,
        active: true,
        coverage: noBaseline,
        propagation: noBaseline,
        advancement: { deltaBlocks: 0, windowSeconds: 86_400, bucketCount: 8 },
      },
      chain
    );
    expect(verdict.state).toBe('failing');
    return { chainId: 51, chainLabel: 'XDC Apothem', nodeName: name, clientType: 'erigon', verdict };
  }

  it('groups four frozen Apothem nodes into one row, every node still reachable', () => {
    const nodes = [
      frozenApothemNode('erigon-apothem'),
      frozenApothemNode('geth-apothem-167.235.13.113'),
      frozenApothemNode('xdc02-apothem-erigon'),
      frozenApothemNode('itlocal-modern-geth-550055'),
    ];
    const entries = buildAttentionList([], nodes);
    expect(entries).toHaveLength(4);

    const groups = groupAttentionEntries(entries);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.count).toBe(4);
    expect(groups[0]!.cause).toBe('lag-frozen');
    expect(groups[0]!.headline).toContain('4 nodes');
    expect(groups[0]!.headline).toContain('frozen');
    // Every affected node must stay reachable via the group's entries.
    expect(groups[0]!.entries.map((e) => e.nodeName).sort()).toEqual(
      ['erigon-apothem', 'geth-apothem-167.235.13.113', 'itlocal-modern-geth-550055', 'xdc02-apothem-erigon'].sort()
    );
  });

  it('does not group entries with different causes on the same chain', () => {
    const frozen = frozenApothemNode('frozen-1');
    const chain = liveChain({ tip: measuredValue(84_948_001), periodMs: 2172.1 });
    const losingGround = evaluateNode(
      {
        blockNumber: 500_000,
        active: true,
        coverage: noBaseline,
        propagation: noBaseline,
        advancement: { deltaBlocks: 100, windowSeconds: 86_400, bucketCount: 8 },
      },
      chain
    );
    expect(losingGround.state).toBe('failing');
    const nodes: FleetNodeEntry[] = [
      { chainId: 51, chainLabel: 'XDC Apothem', nodeName: 'frozen-1', clientType: null, verdict: frozen.verdict },
      { chainId: 51, chainLabel: 'XDC Apothem', nodeName: 'losing-ground-1', clientType: null, verdict: losingGround },
    ];
    const groups = groupAttentionEntries(buildAttentionList([], nodes));
    expect(groups).toHaveLength(2);
    expect(groups.map((g) => g.cause).sort()).toEqual(['lag-frozen', 'lag-losing-ground']);
  });

  it('does not group entries for the same cause on different chains', () => {
    const a = frozenApothemNode('a');
    const nodes: FleetNodeEntry[] = [
      { chainId: 51, chainLabel: 'XDC Apothem', nodeName: 'a', clientType: null, verdict: a.verdict },
      { chainId: 20777, chainLabel: 'Net 20777', nodeName: 'b', clientType: null, verdict: a.verdict },
    ];
    const groups = groupAttentionEntries(buildAttentionList([], nodes));
    expect(groups).toHaveLength(2);
  });

  it('a single-entry group keeps that entry\'s own headline unchanged', () => {
    const nodes: FleetNodeEntry[] = [
      {
        chainId: 51,
        chainLabel: 'XDC Apothem',
        nodeName: 'apothem-follower-3',
        clientType: 'besu',
        verdict: { state: 'offline', reason: 'node has not reported within the freshness window (is_active = false)' },
      },
    ];
    const groups = groupAttentionEntries(buildAttentionList([], nodes));
    expect(groups).toHaveLength(1);
    expect(groups[0]!.headline).toBe('OFFLINE — apothem-follower-3');
  });

  it('sort order (kind, chainId, cause) does not depend on group counts — stable under churn', () => {
    const chains: FleetChainEntry[] = [
      { chainId: 5151, chainLabel: 'Devnet 5151', liveness: 'stalled', activeNodeCount: 12, tipAge: null },
    ];
    const frozenNodes = [frozenApothemNode('f1'), frozenApothemNode('f2')];
    const before = groupAttentionEntries(buildAttentionList(chains, [frozenNodes[0]!]));
    const after = groupAttentionEntries(buildAttentionList(chains, frozenNodes));
    // Same group keys/order before and after a second frozen node joins —
    // only the count on the existing row changes.
    expect(before.map((g) => g.key)).toEqual(after.map((g) => g.key));
    expect(after.find((g) => g.cause === 'lag-frozen')!.count).toBe(2);
  });

  it('never drops the score suffix requirement backwards — detail text no longer states a verdict score', () => {
    const node = frozenApothemNode('n1');
    const entries = buildAttentionList([], [node]);
    expect(entries[0]!.detail).not.toMatch(/verdict score/);
  });
});

// ===========================================================================
// Supplementary breakdowns
// ===========================================================================
describe('groupUnmeasuredNodeReasons', () => {
  it('groups by exact reason text and counts, most common first', () => {
    const make = (reason: string): { verdict: NodeVerdict } => ({ state: 'unmeasured', reason } as never as { verdict: NodeVerdict } );
    const nodes = [
      { verdict: { state: 'unmeasured', reason: 'not enough history' } as NodeVerdict },
      { verdict: { state: 'unmeasured', reason: 'not enough history' } as NodeVerdict },
      { verdict: { state: 'unmeasured', reason: 'chain stalled' } as NodeVerdict },
      { verdict: { state: 'at-head', score: 100, components: {} as never } as NodeVerdict },
    ];
    expect(groupUnmeasuredNodeReasons(nodes)).toEqual([
      { reason: 'not enough history', count: 2 },
      { reason: 'chain stalled', count: 1 },
    ]);
    void make; // unused helper kept for readability of intent above
  });

  it('is empty when nothing is unmeasured', () => {
    expect(groupUnmeasuredNodeReasons([{ verdict: { state: 'at-head', score: 100, components: {} as never } }])).toEqual([]);
  });
});

describe('notEvaluableChainLabels', () => {
  it('names only the chains whose Gate 0 was never wired', () => {
    const chains: FleetChainEntry[] = [
      { chainId: 1, chainLabel: 'A', liveness: 'live', activeNodeCount: 1 },
      { chainId: 2, chainLabel: 'B', liveness: 'unknown', activeNodeCount: 0 },
      { chainId: 3, chainLabel: 'C', liveness: 'stalled', activeNodeCount: 1 },
    ];
    expect(notEvaluableChainLabels(chains)).toEqual(['B']);
  });
});
