/**
 * Unit tests for NodeComparison (Issue #100).
 */
import React from 'react';
import { describe, it, expect } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import NodeComparison from '@/app/fleet/components/NodeComparison';

describe('NodeComparison', () => {
  const nodes = [
    { id: '1', name: 'alpha', client_type: 'geth', client_version: 'v2.6.8', block_height: 1000, peer_count: 10, sync_percent: 99.9, cpu_percent: 20, memory_percent: 40, disk_percent: 50, is_active: true },
    { id: '2', name: 'beta', client_type: 'erigon', client_version: 'v2.60.0', block_height: 999, peer_count: 8, sync_percent: 98.5, cpu_percent: 30, memory_percent: 50, disk_percent: 60, is_active: true },
  ];

  it('renders node selector chips with provided nodes', () => {
    const html = renderToStaticMarkup(<NodeComparison nodes={nodes} />);
    expect(html).toContain('Node Comparison');
    expect(html).toContain('alpha');
    expect(html).toContain('beta');
    expect(html).toContain('Select up to 3 nodes');
  });

  it('prompts to select nodes before showing comparison table', () => {
    const html = renderToStaticMarkup(<NodeComparison nodes={nodes} />);
    expect(html).toContain('Select at least 2 nodes');
  });

  it('#889: renders a distinct empty state for zero fleet nodes, not the selection prompt', () => {
    const html = renderToStaticMarkup(<NodeComparison nodes={[]} />);
    expect(html).toContain('No fleet nodes available to compare.');
    expect(html).not.toContain('Select at least 2 nodes');
  });
});
