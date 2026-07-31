/**
 * Render tests for components/stats/RecentBlocks.tsx — chain mode only
 * since #936 step 2 folded fleet mode into components/stats/ChainBoard.tsx
 * (see __tests__/components/chain-board.test.tsx for that coverage). No
 * jsdom in this project (vitest runs in 'node'), but `react-dom/server`'s
 * `renderToString` needs no DOM — same precedent as
 * __tests__/components/network-selector.test.tsx. formatAge's own
 * behaviour stays covered by __tests__/components/recent-blocks.test.ts;
 * the window-summary/seen-lag math is covered by
 * __tests__/lib/recent-blocks.test.ts.
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import RecentBlocks from '@/components/stats/RecentBlocks';
import type { StatsNetworkSummary, StatsRecentBlock } from '@/lib/hooks/useWebSocket';

/** React SSR interleaves `<!-- -->` hydration-boundary comments between
 *  adjacent expression/text children (e.g. `{count}<!-- --> txs`) — strip
 *  them before substring assertions so tests read the same text a user
 *  would see, not React's internal markers (same helper as
 *  __tests__/components/chain-board.test.tsx). */
function render(el: React.ReactElement): string {
  return renderToString(el).replace(/<!--.*?-->/g, '');
}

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
    const html = render(<RecentBlocks recentByChain={null} networks={[]} chainId={50} />);
    expect(html).toContain('No blocks yet — waiting for the next broadcast');
  });
});

describe('RecentBlocks — chain mode collapse (#936 step 1)', () => {
  it('renders a tip line carrying all five facts inline for the newest block in the window', () => {
    const html = render(
      <RecentBlocks
        recentByChain={{ '50': Array.from({ length: 15 }, (_, i) => block({ number: 105_550_411 - i })) }}
        networks={[network({ chainId: 50 })]}
        chainId={50}
      />
    );
    // Tip = the newest block (index 0) — Block, Txs, Producer, Seen, Age all
    // present in one line.
    expect(html).toContain('#105,550,411');
    expect(html).toContain('5 txs');
    expect(html).toContain('seen +0.2s');
  });

  it('renders the derived window-summary line with the Seen median AND max — the thing that keeps a spike visible while collapsed', () => {
    const miners = ['0xaaa', '0xbbb', '0xccc', '0xddd'];
    const blocks = Array.from({ length: 15 }, (_, i) =>
      block({
        number: 100 - i,
        blockTs: new Date(Date.parse('2026-01-01T00:00:00.000Z') - i * 2000).toISOString(),
        firstSeenAt: new Date(Date.parse('2026-01-01T00:00:00.000Z') - i * 2000 + 100).toISOString(),
        miner: miners[i % miners.length],
      })
    );
    const html = render(
      <RecentBlocks recentByChain={{ '50': blocks }} networks={[network({ chainId: 50 })]} chainId={50} />
    );
    expect(html).toContain('15 blocks');
    expect(html).toContain('cadence');
    expect(html).toContain('4 producers');
    expect(html).toContain('seen median');
    expect(html).toContain('max');
  });

  it('renders a <details> "Show all N blocks" expander wrapping the full table, collapsed by default', () => {
    const blocks = Array.from({ length: 15 }, (_, i) => block({ number: 100 - i }));
    const html = render(
      <RecentBlocks recentByChain={{ '50': blocks }} networks={[network({ chainId: 50 })]} chainId={50} />
    );
    expect(html).toContain('<details');
    expect(html).not.toContain('<details open');
    expect(html).toContain('Show all 15 blocks');
    // The full table (all 15 rows, including e.g. #86) lives inside the
    // expansion, opt-in rather than a tax.
    expect(html).toContain('#86');
  });

  it('never fabricates a cadence figure from a single gap (fewer than 5 blocks)', () => {
    const blocks = [block({ number: 100 }), block({ number: 99 }), block({ number: 98 })];
    const html = render(
      <RecentBlocks recentByChain={{ '50': blocks }} networks={[network({ chainId: 50 })]} chainId={50} />
    );
    expect(html).not.toContain('cadence');
  });

  it('keeps a stale chain honest — no fabricated tip line, no expander that opens nothing (#936 step 4)', () => {
    const html = render(
      <RecentBlocks recentByChain={{}} networks={[network({ chainId: 5151, blocksFresh: false })]} chainId={5151} />
    );
    expect(html).toContain('nodes are still reporting');
    expect(html).not.toContain('waiting for the next broadcast');
    expect(html).not.toContain('<details');
    expect(html).not.toContain('not available');
    expect(html).not.toContain('no data');
  });

  it('shows the generic waiting copy (not a stale claim) when the chain is not known to be stale, with no expander', () => {
    const html = render(
      <RecentBlocks recentByChain={{}} networks={[network({ chainId: 50, blocksFresh: true })]} chainId={50} />
    );
    expect(html).toContain('waiting for the next broadcast');
    expect(html).not.toContain('<details');
  });

  it('links the block number and shows a header explorer link when the chain has one (50/51)', () => {
    const html = render(
      <RecentBlocks recentByChain={{ '50': [block({ number: 105550411 })] }} networks={[network({ chainId: 50 })]} chainId={50} />
    );
    expect(html).toContain('href="https://xdcscan.com/block/105550411"');
    expect(html).toContain('View on');
    expect(html).toContain('xdcscan.com');
  });

  it('never fabricates a link for a chain with no registered explorer, and states the absence exactly once (inside the expansion)', () => {
    const html = render(
      <RecentBlocks recentByChain={{ '20931': [block({ number: 17802 })] }} networks={[network({ chainId: 20931 })]} chainId={20931} />
    );
    expect(html).not.toContain('href="https://');
    expect(html).not.toContain('N/A');
    const occurrences = html.split('No public explorer is known for this network').length - 1;
    expect(occurrences).toBe(1);
  });

  it('mutes a zero Txs value in the tip line and keeps a positive one in the secondary color', () => {
    const html = render(
      <RecentBlocks recentByChain={{ '34093': [block({ number: 1, txCount: 0 })] }} networks={[network({ chainId: 34093 })]} chainId={34093} />
    );
    expect(html).toContain('text-[var(--text-muted)]');
    expect(html).toContain('0 txs');
  });

  it('renders a null miner as an em dash with a title, never a fabricated address', () => {
    const html = render(
      <RecentBlocks recentByChain={{ '50': [block({ miner: null })] }} networks={[network({ chainId: 50 })]} chainId={50} />
    );
    expect(html).toContain('Producer not reported for this block.');
  });

  it('renders the producer correlation chip on the tip line when a coinbase matches', () => {
    const miner = '0x' + 'c'.repeat(40);
    const html = render(
      <RecentBlocks
        recentByChain={{ '50': [block({ miner })] }}
        networks={[network({ chainId: 50 })]}
        chainId={50}
        coinbasesByChain={{ 50: { [miner.toLowerCase()]: 9 } }}
      />
    );
    expect(html).toContain('×9');
  });

  it('renders the Seen segment as "skew", never a negative number, for a chain-27193/24681-shaped negative lag (#936 step 3)', () => {
    const blockTs = '2026-01-01T00:00:00.000Z';
    const firstSeenAt = new Date(new Date(blockTs).getTime() - 690).toISOString();
    const html = render(
      <RecentBlocks
        recentByChain={{ '27193': [block({ number: 1, blockTs, firstSeenAt })] }}
        networks={[network({ chainId: 27193 })]}
        chainId={27193}
      />
    );
    expect(html).toContain('seen skew');
    expect(html).not.toMatch(/seen -0\.\d+s/);
    expect(html).not.toContain('seen +-');
  });
});
