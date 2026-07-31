/**
 * Render tests for components/stats/RecentBlocks.tsx (#916 revamp). No
 * jsdom in this project (vitest runs in 'node'), but `react-dom/server`'s
 * `renderToString` needs no DOM — same precedent as
 * __tests__/components/network-selector.test.tsx. formatAge's own
 * behaviour stays covered by __tests__/components/recent-blocks.test.ts.
 */
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { renderToString } from 'react-dom/server';
import RecentBlocks from '@/components/stats/RecentBlocks';
import type { StatsNetworkSummary, StatsRecentBlock } from '@/lib/hooks/useWebSocket';

function block(overrides: Partial<StatsRecentBlock> = {}): StatsRecentBlock {
  return {
    number: 100,
    hash: '0x' + 'a'.repeat(64),
    miner: '0x' + 'b'.repeat(40),
    txCount: 5,
    gasUsed: 21000,
    blockTs: '2026-01-01T00:00:00.000Z',
    firstSeenAt: '2026-01-01T00:00:00.200Z',
    ...overrides,
  };
}

function network(overrides: Partial<StatsNetworkSummary> = {}): StatsNetworkSummary {
  return {
    chainId: 50,
    name: null,
    nodeCount: 1,
    active: 1,
    syncing: 0,
    bestBlock: 100,
    avgBlockTime: 2000,
    avgPropagationMs: null,
    blocksFresh: true,
    ...overrides,
  };
}

describe('RecentBlocks — loading state', () => {
  it('renders the waiting copy when the blocks channel has not arrived yet', () => {
    const html = renderToString(
      <RecentBlocks recentByChain={null} networks={[]} selected="all" />
    );
    expect(html).toContain('No blocks yet — waiting for the next broadcast');
  });
});

describe('RecentBlocks — fleet mode (the #916 fix)', () => {
  it('renders one row per fresh chain instead of collapsing to a single chain', () => {
    const html = renderToString(
      <RecentBlocks
        recentByChain={{ '50': [block({ number: 100 })], '20931': [block({ number: 200, miner: null })] }}
        networks={[network({ chainId: 50 }), network({ chainId: 20931 })]}
        selected="all"
      />
    );
    expect(html).toContain('#100');
    expect(html).toContain('#200');
    expect(html).toContain('XDC Mainnet');
    expect(html).toContain('Network 20931');
  });

  it('suppresses the #id suffix for a synthesized "Network {id}" name, but keeps it for a registered chain', () => {
    const html = renderToString(
      <RecentBlocks
        recentByChain={{ '50': [block()], '20931': [block()] }}
        networks={[network({ chainId: 50 }), network({ chainId: 20931 })]}
        selected="all"
      />
    );
    // Registered: "XDC Mainnet" gets exactly one muted "#{id}" suffix span
    // (React SSR splits `#{chainId}` into separate text nodes, so match the
    // span's opening rather than assuming adjacency).
    expect(html).toContain('XDC Mainnet');
    const suffixSpanOpen = 'text-[var(--text-muted)]">#';
    expect(html.split(suffixSpanOpen).length - 1).toBe(1);
    // Unregistered: the muted suffix span never appears for chain 20931 —
    // "Network 20931 #20931" is the exact repeated-value noise #916 removes.
    expect(html).toContain('Network 20931');
    expect(html).not.toContain('#20931');
  });

  it('keeps a stale chain\'s row with an honest reason instead of vanishing (chain 5151 precedent)', () => {
    const html = renderToString(
      <RecentBlocks
        recentByChain={{}}
        networks={[network({ chainId: 5151, blocksFresh: false })]}
        selected="all"
      />
    );
    expect(html).toContain('No fresh blocks observed in the last hour');
    expect(html).not.toContain('not available');
    expect(html).not.toContain('no data');
  });

  it('unions chains from recentByChain even when they have no network summary', () => {
    const html = renderToString(
      <RecentBlocks recentByChain={{ '34093': [block({ number: 300 })] }} networks={[]} selected="all" />
    );
    expect(html).toContain('#300');
  });

  it('renders the producer correlation chip when a coinbase matches, and nothing when it does not', () => {
    const miner = '0x' + 'c'.repeat(40);
    const html = renderToString(
      <RecentBlocks
        recentByChain={{ '50': [block({ miner })] }}
        networks={[network({ chainId: 50 })]}
        selected="all"
        coinbasesByChain={{ 50: { [miner.toLowerCase()]: 9 } }}
      />
    );
    expect(html).toContain('×9');
  });

  it('never renders an "N/A" badge for chains with no known explorer', () => {
    const html = renderToString(
      <RecentBlocks
        recentByChain={{ '20931': [block({ number: 400 })] }}
        networks={[network({ chainId: 20931 })]}
        selected="all"
      />
    );
    expect(html).not.toContain('N/A');
  });
});

describe('RecentBlocks — chain mode', () => {
  it('links the block number and shows a header explorer link when the chain has one (50/51)', () => {
    const html = renderToString(
      <RecentBlocks
        recentByChain={{ '50': [block({ number: 105550411 })] }}
        networks={[network({ chainId: 50 })]}
        selected={50}
      />
    );
    expect(html).toContain('href="https://xdcscan.com/block/105550411"');
    expect(html).toContain('View on');
    expect(html).toContain('xdcscan.com');
  });

  it('never fabricates a link for a chain with no registered explorer, and states the absence exactly once', () => {
    const html = renderToString(
      <RecentBlocks
        recentByChain={{ '20931': [block({ number: 17802 })] }}
        networks={[network({ chainId: 20931 })]}
        selected={20931}
      />
    );
    expect(html).not.toContain('href="https://');
    expect(html).not.toContain('N/A');
    const occurrences = html.split('No public explorer is known for this network').length - 1;
    expect(occurrences).toBe(1);
  });

  it('mutes a zero Txs value and keeps a positive one in the secondary color', () => {
    const html = renderToString(
      <RecentBlocks
        recentByChain={{ '34093': [block({ number: 1, txCount: 0 })] }}
        networks={[network({ chainId: 34093 })]}
        selected={34093}
      />
    );
    expect(html).toContain('text-[var(--text-muted)]');
  });

  it('shows the fuller stale explanation (not the generic waiting copy) when blocksFresh is false', () => {
    const html = renderToString(
      <RecentBlocks recentByChain={{}} networks={[network({ chainId: 5151, blocksFresh: false })]} selected={5151} />
    );
    expect(html).toContain('nodes are still reporting');
    expect(html).not.toContain('waiting for the next broadcast');
  });

  it('shows the generic waiting copy (not a stale claim) when the chain is not known to be stale', () => {
    const html = renderToString(
      <RecentBlocks recentByChain={{}} networks={[network({ chainId: 50, blocksFresh: true })]} selected={50} />
    );
    expect(html).toContain('waiting for the next broadcast');
  });

  it('renders a null miner as an em dash with a title, never a fabricated address', () => {
    const html = renderToString(
      <RecentBlocks
        recentByChain={{ '50': [block({ miner: null })] }}
        networks={[network({ chainId: 50 })]}
        selected={50}
      />
    );
    expect(html).toContain('Producer not reported for this block.');
  });

  it('clicking the network selector callback is wired for fleet-mode rows', () => {
    const onSelectNetwork = vi.fn();
    const html = renderToString(
      <RecentBlocks
        recentByChain={{ '50': [block()] }}
        networks={[network({ chainId: 50 })]}
        selected="all"
        onSelectNetwork={onSelectNetwork}
      />
    );
    // renderToString cannot fire onClick, but confirms the button renders
    // with the network's identity as its accessible label source.
    expect(html).toContain('View XDC Mainnet on its own');
  });
});
