/**
 * Unit tests for TopologyMap (Issue #100).
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import TopologyMap from '@/app/fleet/components/TopologyMap';

describe('TopologyMap', () => {
  const nodes = [
    { id: '1', name: 'node-1', clientType: 'geth', status: 'online' as const, peerCount: 5, blockHeight: 100, syncPercent: 99, connectedTo: ['2'], location: 'US' },
    { id: '2', name: 'node-2', clientType: 'erigon', status: 'syncing' as const, peerCount: 3, blockHeight: 90, syncPercent: 92, connectedTo: ['1'], location: 'EU' },
  ];

  it('renders an SVG topology with nodes and edges', () => {
    const html = renderToStaticMarkup(<TopologyMap nodes={nodes} width={400} height={300} />);
    expect(html).toContain('Network Topology');
    expect(html).toContain('<svg');
    expect(html).toContain('node-1');
    expect(html).toContain('node-2');
  });

  it('renders empty state when no nodes are provided', () => {
    const html = renderToStaticMarkup(<TopologyMap nodes={[]} width={400} height={300} />);
    expect(html).toContain('Network Topology');
    expect(html).toContain('<svg');
  });
});
