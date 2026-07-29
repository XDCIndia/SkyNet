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
import StatsNodeTable, { paginateNodes, networkConsistency } from '@/components/stats/StatsNodeTable';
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

  it('renders the first page of row numbers', () => {
    const nodes = Array.from({ length: 30 }, (_, i) => makeNode({ name: `node-${i}`, blockNumber: 200 - i }));
    const html = renderToString(<StatsNodeTable nodes={nodes} bestBlocks={{}} pageSize={25} />);
    expect(html).toContain('>1<');
    expect(html).toContain('>25<');
    expect(html).not.toContain('>26<');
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
