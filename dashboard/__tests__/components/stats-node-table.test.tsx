/**
 * Tests for components/stats/StatsNodeTable (#768 pagination).
 *
 * The dashboard vitest environment is 'node', so these tests use
 * react-dom/server renderToString to assert the initial rendered markup.
 * Interactive paging is covered via the pure paginateNodes helper.
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToString } from 'react-dom/server';
import StatsNodeTable, {
  paginateNodes,
  networkConsistency,
  listIdentityChanged,
  clampPage,
} from '@/components/stats/StatsNodeTable';
import type { StatsNode } from '@/lib/hooks/useWebSocket';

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

describe('paginateNodes', () => {
  it('returns the first page by default', () => {
    const items = [makeNode({ name: 'a' }), makeNode({ name: 'b' }), makeNode({ name: 'c' })];
    expect(paginateNodes(items, 1, 2)).toHaveLength(2);
    expect(paginateNodes(items, 1, 2)[0]!.name).toBe('a');
    expect(paginateNodes(items, 1, 2)[1]!.name).toBe('b');
  });

  it('advances to later pages', () => {
    const items = [makeNode({ name: 'a' }), makeNode({ name: 'b' }), makeNode({ name: 'c' })];
    expect(paginateNodes(items, 2, 2)).toHaveLength(1);
    expect(paginateNodes(items, 2, 2)[0]!.name).toBe('c');
  });

  it('returns the full list when pageSize is non-positive', () => {
    const items = [makeNode(), makeNode({ name: 'b' })];
    expect(paginateNodes(items, 1, 0)).toHaveLength(2);
    expect(paginateNodes(items, 1, -1)).toHaveLength(2);
  });
});

/**
 * #872: pagination auto-reverted to page 1 within seconds of clicking Next,
 * because the page-reset effect was keyed on the `nodes` prop itself —
 * useWebSocket replaces that array wholesale on every ~10s broadcast even
 * when the same rows come back, so the effect fired on every routine
 * telemetry push and page 3+ was never reachable.
 *
 * The fix keys the reset decision on `listIdentityChanged` (list identity —
 * the selected chain filter and page size — never row count or the `nodes`
 * reference) and handles a genuinely shrinking list separately via
 * `clampPage`. Both are pure functions extracted from StatsNodeTable's two
 * pagination effects, tested directly here per this project's no-jsdom
 * precedent (see paginateNodes above).
 */
describe('listIdentityChanged (#872)', () => {
  it('is false for a telemetry refresh that keeps the same chain filter and page size', () => {
    // This is the exact case that regressed: a new `nodes` array reference
    // arrives every ~10s, but the logical list (chain filter) and page size
    // are unchanged, so the page must be preserved.
    expect(listIdentityChanged({ listId: 'all', pageSize: 25 }, { listId: 'all', pageSize: 25 })).toBe(false);
    expect(listIdentityChanged({ listId: 51, pageSize: 25 }, { listId: 51, pageSize: 25 })).toBe(false);
  });

  it('is true when the chain filter (?net=) changes', () => {
    expect(listIdentityChanged({ listId: 'all', pageSize: 25 }, { listId: 51, pageSize: 25 })).toBe(true);
    expect(listIdentityChanged({ listId: 50, pageSize: 25 }, { listId: 51, pageSize: 25 })).toBe(true);
  });

  it('is true when pageSize changes', () => {
    expect(listIdentityChanged({ listId: 'all', pageSize: 25 }, { listId: 'all', pageSize: 50 })).toBe(true);
  });

  it('is false when only the row count would have changed (row count is not part of the identity)', () => {
    // listIdentityChanged never even sees row count — a shrinking list on
    // the same chain filter must NOT hard-reset to page 1; that case is
    // clampPage's job (tested below), so it can land on the last valid
    // page instead of jumping back to page 1.
    expect(listIdentityChanged({ listId: 'all', pageSize: 25 }, { listId: 'all', pageSize: 25 })).toBe(false);
  });
});

describe('clampPage (#872)', () => {
  it('leaves an in-range page untouched', () => {
    expect(clampPage(2, 3)).toBe(2);
  });

  it('clamps down to the last valid page when the list shrinks', () => {
    // e.g. user was on page 3 of 3, then the fleet drops enough nodes that
    // only 2 pages remain — land on page 2, not page 1.
    expect(clampPage(3, 2)).toBe(2);
  });

  it('never returns less than page 1, even for a totalPages of 0', () => {
    expect(clampPage(1, 0)).toBe(1);
    expect(clampPage(5, 0)).toBe(1);
  });
});

describe('StatsNodeTable', () => {
  it('renders pagination controls when nodes exceed the page size', () => {
    const nodes = Array.from({ length: 30 }, (_, i) => makeNode({ name: `node-${i}`, blockNumber: 200 - i }));
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    // React SSR inserts comment nodes between text siblings; use regex to match.
    expect(html).toMatch(/Page\s*<!--\s*-->\s*1/);
    expect(html).toContain('Next');
    expect(html).toContain('1<!-- -->–<!-- -->25<!-- --> of <!-- -->30<!-- --> nodes');
  });

  it('does not render pagination controls when nodes fit on one page', () => {
    const nodes = Array.from({ length: 10 }, (_, i) => makeNode({ name: `node-${i}` }));
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).not.toContain('Page 1');
    expect(html).not.toContain('Next');
  });

  it('#872: accepts an explicit listId (chain filter identity) and still renders normally', () => {
    // No behavioural assertion beyond "still renders" here — listId only
    // affects the client-side reset effect (covered by listIdentityChanged
    // above), which renderToString never runs. This just guards against a
    // prop-wiring regression (e.g. a typo'd default breaking the initial render).
    const nodes = Array.from({ length: 30 }, (_, i) => makeNode({ name: `node-${i}`, blockNumber: 200 - i }));
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} listId={51} />);
    expect(html).toMatch(/Page\s*<!--\s*-->\s*1/);
  });

  it('renders the first page of row numbers', () => {
    const nodes = Array.from({ length: 30 }, (_, i) => makeNode({ name: `node-${i}`, blockNumber: 200 - i }));
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('>1<');
    expect(html).toContain('>25<');
    expect(html).not.toContain('>26<');
  });
});

/**
 * #888: badge every node with its data source (agent-managed vs
 * ethstats-discovered peer). Reuses lib/node-source.ts's already-shipped
 * `deriveNodeSource`/`nodeSourceInfo` (#877) rather than new logic.
 *
 * Of ~393 nodes on /stats, 3 are agent-managed and ~390 are ethstats peers;
 * peers must be labelled, never hidden or fabricated as 0/blank (#888
 * acceptance: "Do not hide peers ... this is labelling, not filtering").
 * None of this table's existing columns (block/peers/pending/latency/
 * propagation/uptime) are agent-only — they are all populated by the
 * ethstats ingest path (lib/ethstats-ingest.ts) — so this suite also pins
 * that peers keep their real values alongside the new badge.
 */
describe('NodeSourceBadge (#888)', () => {
  it('labels an agent-managed node "Managed"', () => {
    const nodes = [makeNode({ name: 'agent-node', hasApiKey: true })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('Managed');
    expect(html).toContain('Agent-managed');
  });

  it('labels an ethstats-discovered peer "Peer" — never 0/blank for the classification itself', () => {
    const nodes = [makeNode({ name: 'peer-node', hasApiKey: false })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('Peer');
    expect(html).toContain('Ethstats-discovered peer');
  });

  it('treats a missing hasApiKey (payloads predating the field) as a peer, not managed', () => {
    // makeNode's base template does not set hasApiKey at all, matching a
    // wire payload from before the field existed.
    const nodes = [makeNode({ name: 'legacy-node' })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('Peer');
  });

  it('a peer keeps its real, non-agent-only telemetry values — badging is labelling, not filtering', () => {
    const nodes = [
      makeNode({ name: 'peer-with-data', hasApiKey: false, peers: 37, pending: 4, latencyMs: 88, blockNumber: 555 }),
    ];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    // Real ethstats-sourced values must still render, not '—'.
    expect(html).toContain('>37<');
    expect(html).toContain('>4<');
    expect(html).toContain('88ms');
    expect(html).toContain('555');
  });

  it('a managed node also shows its real telemetry values (badge does not gate ordinary columns)', () => {
    const nodes = [
      makeNode({ name: 'managed-with-data', hasApiKey: true, peers: 12, pending: 0, latencyMs: 15 }),
    ];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('Managed');
    expect(html).toContain('>12<');
    expect(html).toContain('15ms');
  });

  it('renders a Source column header', () => {
    const nodes = [makeNode({ name: 'n' })];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('>Source<');
  });
});

// #869: Network column tick/cross/question indicator.
describe('networkConsistency', () => {
  it('is "consistent" when the reported network agrees with the registered chain id', () => {
    expect(networkConsistency(makeNode({ chainId: 50, network: 'mainnet' }))).toBe('consistent');
    expect(networkConsistency(makeNode({ chainId: 51, network: 'apothem' }))).toBe('consistent');
    expect(networkConsistency(makeNode({ chainId: 34093, network: 'chain-34093' }))).toBe('consistent');
  });

  it('is "mismatched" when a registered chain id disagrees with the reported network', () => {
    // The #826 failure mode: network string says mainnet, chain id says otherwise.
    expect(networkConsistency(makeNode({ chainId: 5151, network: 'mainnet' }))).toBe('mismatched');
    expect(networkConsistency(makeNode({ chainId: 50, network: 'apothem' }))).toBe('mismatched');
  });

  it('is "unknown" — not "mismatched" — for a chain id with no registry entry', () => {
    // Chain admission is dynamic (#826): an id absent from the registry is
    // unrecognized, not wrong. This must never fall through to "mismatched".
    expect(networkConsistency(makeNode({ chainId: 999999, network: 'chain-999999' }))).toBe('unknown');
    expect(networkConsistency(makeNode({ chainId: 999999, network: 'anything-else' }))).toBe('unknown');
  });

  it('is "unknown" when chainId is null', () => {
    expect(networkConsistency(makeNode({ chainId: null, network: null }))).toBe('unknown');
  });

  it('renders a cross for a mismatch and never a cross for an unknown chain', () => {
    const nodes = [
      makeNode({ name: 'good', chainId: 50, network: 'mainnet' }),
      makeNode({ name: 'bad', chainId: 5151, network: 'mainnet' }),
      makeNode({ name: 'novel-chain', chainId: 999999, network: 'chain-999999' }),
    ];
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);

    expect(html).toContain('Network consistent: &quot;mainnet&quot; matches chain id 50');
    expect(html).toContain('Network mismatch: node reports &quot;mainnet&quot; but chain id 5151 expects &quot;devnet&quot;');
    expect(html).toContain('not in the registry');

    // The unknown-chain row's accessible label must never contain "mismatch".
    const novelChainLabelStart = html.indexOf('not in the registry');
    expect(html.slice(Math.max(0, novelChainLabelStart - 200), novelChainLabelStart)).not.toContain('mismatch');
  });
});
