/**
 * Tests for components/stats/ChainBoard (#925 step 3; #936 step 2 folds the
 * fleet-mode Recent Blocks panel into this board: a Seen column plus a
 * chevron row-expansion into the same 5-column block table chain mode uses).
 *
 * The dashboard vitest environment is 'node' (no jsdom), so — same
 * precedent as __tests__/components/stats-node-table.test.tsx — these use
 * react-dom/server renderToString to assert the initial rendered markup.
 * ChainBoard's own fetch-driven useEffects (tip age, dead-chain last-seen)
 * never run under renderToString (no commit phase), so this only exercises
 * the SYNCHRONOUS render: verdict/attention-sort logic (already covered
 * exhaustively in __tests__/lib/chain-board.test.ts) plus the JSX branches
 * that consume it, and the new Seen/chevron columns which are driven
 * entirely by `recentByChain` (a plain prop, no fetch). `tipAges`/dead-chain
 * data therefore always start unmeasured/closed here, which is itself a
 * real, correct rendered state (before the first fetch resolves) — never a
 * fabricated placeholder.
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import ChainBoard from '@/components/stats/ChainBoard';
import type { StatsNetworkSummary, StatsNode, StatsRecentBlock } from '@/lib/hooks/useWebSocket';
import type { ChainVerdictContext } from '@/lib/stats-underperformance';
import { measuredValue } from '@/lib/measured-contract';

/** React SSR interleaves `<!-- -->` hydration-boundary comments between
 *  adjacent text expressions (e.g. `{count}<!-- --> chain<!-- -->s`) —
 *  strip them before substring assertions so tests read the same text a
 *  user would see, not React's internal markers. */
function stripSsrComments(html: string): string {
  return html.replace(/<!--.*?-->/g, '');
}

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

function makeBlock(overrides: Partial<StatsRecentBlock> = {}): StatsRecentBlock {
  return {
    number: 100,
    hash: '0x' + 'a'.repeat(64),
    miner: '0x' + 'b'.repeat(40),
    txCount: 0,
    gasUsed: 21000,
    blockTs: '2026-01-01T00:00:00.000Z',
    firstSeenAt: '2026-01-01T00:00:00.200Z',
    ...overrides,
  };
}

describe('ChainBoard', () => {
  it('renders one row per live chain with the eight documented columns (+Seen), and excludes dead chains', () => {
    const network = [
      makeSummary({ chainId: 50, nodeCount: 1 }),
      makeSummary({ chainId: 5151, name: 'XDC Devnet', nodeCount: 2 }),
      makeSummary({ chainId: 20250, nodeCount: 0 }), // dead — must not get a row
    ];
    const nodes = [
      makeNode({ chainId: 50, name: 'mainnet-node' }),
      makeNode({ chainId: 5151, name: 'devnet-a' }),
      makeNode({ chainId: 5151, name: 'devnet-b' }),
    ];
    const chainVerdictContext: Record<number, ChainVerdictContext> = {
      50: { liveness: 'live', tip: measuredValue(100), periodMs: 2000 },
      5151: {
        liveness: 'stalled',
        livenessReason: 'chain tip has not advanced in over an hour',
        tip: measuredValue(50),
        periodMs: null,
      },
    };

    const html = renderToString(
      <ChainBoard
        network={network}
        nodes={nodes}
        chainVerdictContext={chainVerdictContext}
        nodeBaselines={{}}
        blocksCharts={null}
        recentByChain={null}
        onSelectChain={() => {}}
        now={Date.now()}
      />
    );

    expect(html).toContain('XDC Mainnet');
    expect(html).toContain('XDC Devnet');
    expect(html).not.toContain('Network 20250');
    for (const label of ['Chain', 'Tip', 'Age', 'Seen', 'Nodes', 'Clients', 'Verdicts', 'Trend']) {
      expect(html).toContain(`>${label}<`);
    }
    // The stalled chain's chain-level glyph — never colour alone, a real
    // accessible label accompanies the glyph.
    expect(html).toContain('Chain stalled');
    // Every node on the stalled chain reads unmeasured (Gate 0), never
    // healthy — the non-negotiable this whole feature exists to enforce.
    expect(html).toContain('2 unmeasured');
  });

  it('renders the "no live chains" honest empty state rather than an empty table', () => {
    const html = renderToString(
      <ChainBoard
        network={[]}
        nodes={[]}
        chainVerdictContext={{}}
        nodeBaselines={{}}
        blocksCharts={null}
        recentByChain={null}
        onSelectChain={() => {}}
        now={Date.now()}
      />
    );
    expect(html).toContain('No chains have reported a live node');
  });

  it('surfaces the collapsed dead-chain disclosure with a re-measured count, never a hardcoded one', () => {
    const network = [
      makeSummary({ chainId: 50, nodeCount: 1 }),
      makeSummary({ chainId: 20250, nodeCount: 0 }),
      makeSummary({ chainId: 9821720740, nodeCount: 0 }),
    ];
    const nodes = [makeNode({ chainId: 50 })];
    const chainVerdictContext: Record<number, ChainVerdictContext> = {
      50: { liveness: 'live', tip: measuredValue(100), periodMs: 2000 },
    };
    const html = renderToString(
      <ChainBoard
        network={network}
        nodes={nodes}
        chainVerdictContext={chainVerdictContext}
        nodeBaselines={{}}
        blocksCharts={null}
        recentByChain={null}
        onSelectChain={() => {}}
        now={Date.now()}
      />
    );
    expect(stripSsrComments(html)).toContain('2 chains have history but no live nodes');
  });

  it('never fabricates a trend sparkline for a chain with no measured charts data', () => {
    const network = [makeSummary({ chainId: 50, nodeCount: 1 })];
    const nodes = [makeNode({ chainId: 50 })];
    const chainVerdictContext: Record<number, ChainVerdictContext> = {
      50: { liveness: 'live', tip: measuredValue(100), periodMs: 2000 },
    };
    const html = renderToString(
      <ChainBoard
        network={network}
        nodes={nodes}
        chainVerdictContext={chainVerdictContext}
        nodeBaselines={{}}
        blocksCharts={{}}
        recentByChain={null}
        onSelectChain={() => {}}
        now={Date.now()}
      />
    );
    expect(html).toContain('unmeasured');
    expect(html).not.toMatch(/[▁▂▃▄▅▆▇█]{2,}/);
  });

  // =========================================================================
  // #936 step 2 — Seen column (from `recentByChain[chainId][0]`) and the
  // chevron row-expansion that reuses the identical chain-mode block table.
  // =========================================================================

  it('renders Seen from the latest observed block per row, honestly — for a chain with no block data yet, never a fabricated value', () => {
    const network = [makeSummary({ chainId: 50, nodeCount: 1 })];
    const nodes = [makeNode({ chainId: 50 })];
    const chainVerdictContext: Record<number, ChainVerdictContext> = {
      50: { liveness: 'live', tip: measuredValue(100), periodMs: 2000 },
    };
    const html = renderToString(
      <ChainBoard
        network={network}
        nodes={nodes}
        chainVerdictContext={chainVerdictContext}
        nodeBaselines={{}}
        blocksCharts={null}
        recentByChain={{ '50': [makeBlock({ blockTs: '2026-01-01T00:00:00.000Z', firstSeenAt: '2026-01-01T00:00:00.300Z' })] }}
        onSelectChain={() => {}}
        now={Date.now()}
      />
    );
    expect(html).toContain('+0.3s');
  });

  it('renders Seen as "skew", never a negative number, for a chain-27193/24681-shaped negative lag (#936 step 3)', () => {
    const network = [makeSummary({ chainId: 27193, nodeCount: 1 })];
    const nodes = [makeNode({ chainId: 27193 })];
    const chainVerdictContext: Record<number, ChainVerdictContext> = {
      27193: { liveness: 'live', tip: measuredValue(100), periodMs: 2000 },
    };
    const blockTs = '2026-01-01T00:00:00.000Z';
    const firstSeenAt = new Date(new Date(blockTs).getTime() - 690).toISOString();
    const html = renderToString(
      <ChainBoard
        network={network}
        nodes={nodes}
        chainVerdictContext={chainVerdictContext}
        nodeBaselines={{}}
        blocksCharts={null}
        recentByChain={{ '27193': [makeBlock({ blockTs, firstSeenAt })] }}
        onSelectChain={() => {}}
        now={Date.now()}
      />
    );
    expect(html).toContain('skew');
    expect(html).not.toMatch(/-0\.\d+s/);
  });

  it('renders a chevron expand affordance for a row with a block window, wired via aria-expanded/aria-controls', () => {
    const network = [makeSummary({ chainId: 50, nodeCount: 1 })];
    const nodes = [makeNode({ chainId: 50 })];
    const chainVerdictContext: Record<number, ChainVerdictContext> = {
      50: { liveness: 'live', tip: measuredValue(100), periodMs: 2000 },
    };
    const html = renderToString(
      <ChainBoard
        network={network}
        nodes={nodes}
        chainVerdictContext={chainVerdictContext}
        nodeBaselines={{}}
        blocksCharts={null}
        recentByChain={{ '50': [makeBlock({ number: 42 })] }}
        onSelectChain={() => {}}
        now={Date.now()}
      />
    );
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('Expand XDC Mainnet block details');
  });

  it('renders no chevron (an affordance that opens nothing is a lie) for a live, non-stalled chain with no block data yet', () => {
    const network = [makeSummary({ chainId: 50, nodeCount: 1 })];
    const nodes = [makeNode({ chainId: 50 })];
    const chainVerdictContext: Record<number, ChainVerdictContext> = {
      50: { liveness: 'live', tip: measuredValue(100), periodMs: 2000 },
    };
    const html = renderToString(
      <ChainBoard
        network={network}
        nodes={nodes}
        chainVerdictContext={chainVerdictContext}
        nodeBaselines={{}}
        blocksCharts={null}
        recentByChain={null}
        onSelectChain={() => {}}
        now={Date.now()}
      />
    );
    expect(html).not.toContain('aria-expanded');
  });

  it('still renders a chevron for a stalled chain even with no fresh block window (its expansion holds the stalled reason)', () => {
    const network = [makeSummary({ chainId: 5151, name: 'XDC Devnet', nodeCount: 1 })];
    const nodes = [makeNode({ chainId: 5151 })];
    const chainVerdictContext: Record<number, ChainVerdictContext> = {
      5151: {
        liveness: 'stalled',
        livenessReason: 'chain tip has not advanced in over an hour',
        tip: measuredValue(50),
        periodMs: null,
      },
    };
    const html = renderToString(
      <ChainBoard
        network={network}
        nodes={nodes}
        chainVerdictContext={chainVerdictContext}
        nodeBaselines={{}}
        blocksCharts={null}
        recentByChain={null}
        onSelectChain={() => {}}
        now={Date.now()}
      />
    );
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('Expand XDC Devnet block details');
  });
});
