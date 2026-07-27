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
import StatsNodeTable, { paginateNodes } from '@/components/stats/StatsNodeTable';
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
