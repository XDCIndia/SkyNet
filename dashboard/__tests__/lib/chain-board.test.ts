import { describe, it, expect } from 'vitest';
import {
  buildChainBoardRows,
  chainAttentionBucket,
  chainClientBreakdown,
  compareChainBoardRows,
  computeChainNodeVerdicts,
  deadChainCount,
  deadChains,
  deriveChainTrend,
  formatVerdictSummary,
  type ChainBoardRow,
} from '@/lib/chain-board';
import type { ChainVerdictContext, FleetSummary, NodeBaselineInput } from '@/lib/stats-underperformance';
import { measuredValue, unmeasured } from '@/lib/measured-contract';
import type { StatsNetworkSummary, StatsNode } from '@/lib/hooks/useWebSocket';

function makeNode(overrides: Partial<StatsNode> = {}): StatsNode {
  return {
    name: 'node-a',
    chainId: 50,
    network: 'mainnet',
    ip: '1.2.3.4',
    coinbase: null,
    clientType: 'geth',
    clientVersion: null,
    blockNumber: 100,
    blockHash: null,
    peers: 10,
    pending: 2,
    gasPrice: null,
    latencyMs: 42,
    active: true,
    syncing: false,
    mining: true,
    uptimePercent: 99,
    propagationMs: 300,
    lastCommitted: null,
    lat: null,
    lng: null,
    country: null,
    ...overrides,
  };
}

function makeSummary(overrides: Partial<StatsNetworkSummary> = {}): StatsNetworkSummary {
  return {
    chainId: 50,
    name: 'XDC Mainnet',
    nodeCount: 1,
    active: 1,
    syncing: 0,
    bestBlock: 100,
    avgBlockTime: 2000,
    avgPropagationMs: 300,
    blocksFresh: true,
    ...overrides,
  };
}

const LIVE_CTX: ChainVerdictContext = { liveness: 'live', tip: measuredValue(1000), periodMs: 2000 };
const STALLED_CTX: ChainVerdictContext = {
  liveness: 'stalled',
  livenessReason: 'chain tip has not advanced in over an hour',
  tip: measuredValue(500),
  periodMs: null,
};

describe('chainAttentionBucket', () => {
  const emptySummary: FleetSummary = { atHead: 0, syncing: 0, degraded: 0, failing: 0, offline: 0, unmeasured: 0, total: 0 };

  it('stalled liveness always wins, regardless of node verdicts', () => {
    expect(chainAttentionBucket('stalled', { ...emptySummary, atHead: 10 })).toBe('stalled');
  });

  it('failing beats degraded on a live chain', () => {
    expect(chainAttentionBucket('live', { ...emptySummary, failing: 1, degraded: 5 })).toBe('failing');
  });

  it('degraded beats quiet', () => {
    expect(chainAttentionBucket('live', { ...emptySummary, degraded: 1 })).toBe('degraded');
  });

  it('an all-at-head live chain is quiet', () => {
    expect(chainAttentionBucket('live', { ...emptySummary, atHead: 5 })).toBe('quiet');
  });

  it('unknown liveness (Gate 0 never wired) is NOT fabricated as stalled', () => {
    expect(chainAttentionBucket('unknown', emptySummary)).toBe('quiet');
  });
});

describe('deriveChainTrend', () => {
  it('is unmeasured with the shared Gate-0 reason when the chain is stalled', () => {
    const r = deriveChainTrend({ liveness: 'stalled', blockTimeMs: [2000, 2001, 1999] });
    expect(r.measured).toBe(false);
    if (!r.measured) expect(r.reason).toMatch(/hour/);
  });

  it('is unmeasured when liveness was never wired', () => {
    const r = deriveChainTrend({ liveness: 'unknown', blockTimeMs: [2000, 2001] });
    expect(r.measured).toBe(false);
  });

  it('is unmeasured (never a flat fabricated line) with fewer than 2 real points', () => {
    expect(deriveChainTrend({ liveness: 'live', blockTimeMs: [] }).measured).toBe(false);
    expect(deriveChainTrend({ liveness: 'live', blockTimeMs: [2000] }).measured).toBe(false);
    expect(deriveChainTrend({ liveness: 'live', blockTimeMs: [null, null, 2000] }).measured).toBe(false);
  });

  it('is measured with the real (non-null) values when there are at least 2', () => {
    const r = deriveChainTrend({ liveness: 'live', blockTimeMs: [2000, null, 1998, 2002] });
    expect(r.measured).toBe(true);
    if (r.measured) expect(r.value).toEqual([2000, 1998, 2002]);
  });
});

describe('formatVerdictSummary', () => {
  it('renders every non-zero bucket, atHead last', () => {
    expect(
      formatVerdictSummary({ atHead: 13, syncing: 0, degraded: 0, failing: 1, offline: 0, unmeasured: 0, total: 14 })
    ).toBe('1 failing, 13 at head');
  });

  it('is honest about zero nodes rather than an empty string', () => {
    expect(formatVerdictSummary({ atHead: 0, syncing: 0, degraded: 0, failing: 0, offline: 0, unmeasured: 0, total: 0 })).toBe(
      'no nodes reporting'
    );
  });
});

describe('computeChainNodeVerdicts', () => {
  it('falls back to an unknown/unmeasured context rather than throwing when a chain has no wired context', () => {
    const nodes = [makeNode({ chainId: 999 })];
    const verdicts = computeChainNodeVerdicts(nodes, undefined, {});
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]!.state).toBe('unmeasured');
  });

  it('every node on a stalled chain reads unmeasured, never healthy', () => {
    const nodes = [makeNode({ chainId: 5151, active: true }), makeNode({ chainId: 5151, active: true, name: 'b' })];
    const verdicts = computeChainNodeVerdicts(nodes, STALLED_CTX, {});
    expect(verdicts.every((v) => v.state === 'unmeasured')).toBe(true);
  });
});

describe('chainClientBreakdown', () => {
  it('counts distinct client keys, most-common first', () => {
    const nodes = [
      makeNode({ clientType: 'geth', clientVersion: null }),
      makeNode({ clientType: 'geth', clientVersion: null }),
      makeNode({ clientType: null, clientVersion: 'reth/v1.0.0' }),
    ];
    expect(chainClientBreakdown(nodes)).toEqual([
      { key: 'geth', count: 2 },
      { key: 'reth', count: 1 },
    ]);
  });
});

describe('buildChainBoardRows — the non-negotiable: stalled chain and failing node both surface', () => {
  const network: StatsNetworkSummary[] = [
    makeSummary({ chainId: 5151, name: 'XDC Devnet', nodeCount: 2 }),
    makeSummary({ chainId: 34093, name: 'Network 34093', nodeCount: 2 }),
    makeSummary({ chainId: 50, name: 'XDC Mainnet', nodeCount: 1 }),
    // A chain with history but zero live nodes must NOT get a board row.
    makeSummary({ chainId: 20250, name: 'Network 20250', nodeCount: 0 }),
  ];

  const nodes: StatsNode[] = [
    makeNode({ chainId: 5151, name: 'devnet-a', blockNumber: 329306, active: true }),
    makeNode({ chainId: 5151, name: 'devnet-b', blockNumber: 329306, active: true }),
    // Frozen validator: reports active, but its own blockNumber is far behind
    // the resolved tip (1000) -> Signal A must flag it failing.
    makeNode({ chainId: 34093, name: 'xone-prod-validator', blockNumber: 100, active: true }),
    makeNode({ chainId: 34093, name: 'healthy-node', blockNumber: 998, active: true }),
    makeNode({ chainId: 50, name: 'mainnet-node', blockNumber: 1000, active: true }),
  ];

  const chainVerdictContext: Record<number, ChainVerdictContext> = {
    5151: STALLED_CTX,
    34093: LIVE_CTX,
    50: LIVE_CTX,
  };

  const rows = buildChainBoardRows({
    network,
    nodes,
    chainVerdictContext,
    nodeBaselines: {},
    tipAges: {
      5151: measuredValue({ blockNumber: 329306, blockTs: '2026-07-27T00:00:00.000Z', ageMs: 191_000_000 }),
      34093: measuredValue({ blockNumber: 1000, blockTs: '2026-07-31T00:00:00.000Z', ageMs: 2000 }),
      50: measuredValue({ blockNumber: 1000, blockTs: '2026-07-31T00:00:00.000Z', ageMs: 2000 }),
    },
    blocksCharts: {},
  });

  it('excludes the dead chain (20250) from the board entirely', () => {
    expect(rows.find((r) => r.chainId === 20250)).toBeUndefined();
  });

  it('surfaces the stalled chain as row 1', () => {
    expect(rows[0]!.chainId).toBe(5151);
    expect(rows[0]!.bucket).toBe('stalled');
    expect(rows[0]!.verdictSummary.unmeasured).toBe(2);
  });

  it('surfaces the failing chain (frozen validator) ahead of the quiet chain', () => {
    const failingRow = rows.find((r) => r.chainId === 34093)!;
    const quietRow = rows.find((r) => r.chainId === 50)!;
    expect(failingRow.bucket).toBe('failing');
    expect(failingRow.verdictSummary.failing).toBeGreaterThanOrEqual(1);
    expect(rows.indexOf(failingRow)).toBeLessThan(rows.indexOf(quietRow));
  });

  it('never fabricates the mainnet explorer link for the private devnet/34093', () => {
    const mainnetRow = rows.find((r) => r.chainId === 50)!;
    const devnetRow = rows.find((r) => r.chainId === 5151)!;
    const chain34093Row = rows.find((r) => r.chainId === 34093)!;
    expect(mainnetRow.hasExplorer).toBe(true);
    expect(devnetRow.hasExplorer).toBe(false);
    expect(chain34093Row.hasExplorer).toBe(false);
  });

  it('carries the tip supplied by the caller, never re-deriving it', () => {
    const devnetRow = rows.find((r) => r.chainId === 5151)!;
    expect(devnetRow.tip.measured).toBe(true);
    if (devnetRow.tip.measured) expect(devnetRow.tip.value.blockNumber).toBe(329306);
  });

  it('reads unmeasured tip (not a silent 0) for a chain the caller has not fetched yet', () => {
    const rows2 = buildChainBoardRows({
      network,
      nodes,
      chainVerdictContext,
      nodeBaselines: {},
      tipAges: {},
      blocksCharts: {},
    });
    for (const row of rows2) {
      expect(row.tip.measured).toBe(false);
    }
  });
});

describe('compareChainBoardRows', () => {
  function row(overrides: Partial<ChainBoardRow>): ChainBoardRow {
    return {
      chainId: 1,
      identity: { chainId: 1, name: 'Network 1', dotClass: 'x', showIdSuffix: false },
      nodeCount: 1,
      liveness: 'live',
      tip: unmeasured('x'),
      verdictSummary: { atHead: 1, syncing: 0, degraded: 0, failing: 0, offline: 0, unmeasured: 0, total: 1 },
      verdictSummaryText: '1 at head',
      clientBreakdown: [{ key: 'geth', count: 1 }],
      hasExplorer: false,
      trend: unmeasured('x'),
      gasPrice: unmeasured('x'),
      country: unmeasured('x'),
      bucket: 'quiet',
      ...overrides,
    };
  }

  it('orders stalled > failing > degraded > quiet', () => {
    const rows = [row({ chainId: 1, bucket: 'quiet' }), row({ chainId: 2, bucket: 'stalled' }), row({ chainId: 3, bucket: 'degraded' })];
    const sorted = [...rows].sort(compareChainBoardRows);
    expect(sorted.map((r) => r.chainId)).toEqual([2, 3, 1]);
  });

  it('breaks ties within a bucket by chainId ascending', () => {
    const rows = [row({ chainId: 20931, bucket: 'quiet' }), row({ chainId: 747, bucket: 'quiet' })];
    const sorted = [...rows].sort(compareChainBoardRows);
    expect(sorted.map((r) => r.chainId)).toEqual([747, 20931]);
  });
});

describe('dead chains disclosure', () => {
  const network: StatsNetworkSummary[] = [
    makeSummary({ chainId: 50, nodeCount: 1 }),
    makeSummary({ chainId: 20250, nodeCount: 0 }),
    makeSummary({ chainId: 9821720740, nodeCount: 0 }),
  ];

  it('deadChainCount re-measures from the live payload, never a hardcoded constant', () => {
    expect(deadChainCount(network)).toBe(2);
    expect(deadChainCount([...network, makeSummary({ chainId: 919191, nodeCount: 0 })])).toBe(3);
  });

  it('deadChains lists only zero-live chains, sorted by chainId, with last-seen when known', () => {
    const entries = deadChains(network, { '20250': '2026-07-20T10:00:00.000Z' });
    expect(entries.map((e) => e.chainId)).toEqual([20250, 9821720740]);
    expect(entries[0]!.lastSeen).toBe('2026-07-20T10:00:00.000Z');
    expect(entries[1]!.lastSeen).toBeNull();
  });
});
