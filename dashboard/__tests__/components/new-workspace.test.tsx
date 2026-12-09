import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StatsNode, StatsNodesPayload } from '@/lib/hooks/useWebSocket';

const state = vi.hoisted(() => ({
  search: '', nodes: null as StatsNodesPayload | null,
  connected: false, lastNodesAt: null as number | null,
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(state.search),
}));
vi.mock('next/link', () => ({ default: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props}>{children}</a> }));
vi.mock('@/lib/hooks/useWebSocket', () => ({
  useWebSocket: () => ({ nodes: state.nodes, blocks: null, connected: state.connected,
    lastNodesAt: state.lastNodesAt, error: null, subscribe: vi.fn() }),
}));
import NewWorkspace from '@/components/new/NewWorkspace';

function testNode(overrides: Partial<StatsNode> = {}): StatsNode {
  return {
    name: 'node-east', chainId: 2040, network: 'Net2040', ip: null, coinbase: null,
    clientType: 'Geth', clientVersion: null, blockNumber: 100, blockHash: null,
    peers: 0, pending: null, gasPrice: null, latencyMs: null, active: true,
    syncing: false, mining: null, uptimePercent: null, propagationMs: null,
    lastCommitted: null, lat: null, lng: null, country: null, ...overrides,
  };
}
function render(path: string[] = []): string {
  return renderToStaticMarkup(<NewWorkspace initialData={state.nodes} initialChainIds={[2040, 50]} path={path} />);
}

describe('opt-in workspace data presentation', () => {
  beforeEach(() => { state.search = ''; state.nodes = null; state.connected = false; state.lastNodesAt = null; });

  it('shows a waiting state rather than fabricated zero or healthy metrics', () => {
    const html = render();
    expect(html).toContain('Waiting for network observations');
    expect(html).not.toContain('Observed nodes</span>');
    expect(html).not.toContain('Live feed');
    expect(html).toContain('aria-label="Find a page or tool"');
  });

  it('prioritizes review evidence and retains genuine zero and missing values', () => {
    state.search = 'net=2040';
    state.nodes = { network: [{ chainId: 2040, name: null, nodeCount: 1, active: 1,
      syncing: 0, bestBlock: 102, avgBlockTime: null, avgPropagationMs: null, blocksFresh: true }],
      nodes: [testNode()] };
    const html = render();
    expect(html).toContain('2 blocks behind observed head');
    expect(html.indexOf('Needs review')).toBeLessThan(html.indexOf('Block time'));
    expect(html).toMatch(/data-label="Peers"[^>]*>0<\/td>/);
    expect(html).toContain('Not measured');
    expect(html).toContain('Initial snapshot');
    expect(html).not.toContain('Live feed');
  });

  it('does not turn a stale chain head into a behind signal', () => {
    state.nodes = { network: [{ chainId: 2040, name: null, nodeCount: 1, active: 1,
      syncing: 0, bestBlock: 999999, avgBlockTime: null, avgPropagationMs: null, blocksFresh: false }], nodes: [testNode()] };
    const html = render();
    expect(html).not.toContain('behind observed head');
    expect(html).toContain('No listed review signals');
    expect(html).toContain('This does not confirm network health');
  });

  it('does not pass tool-search text into the node-name filter', () => {
    state.search = 'net=2040&q=nodes';
    const html = render(['pages']);
    expect(html).toContain('href="/new/nodes?net=2040"');
    expect(html).not.toContain('href="/new/nodes?net=2040&amp;q=nodes"');
    expect(html).toContain('Current view');
  });

  it('keeps the all-network origin and filters on investigation return links', () => {
    state.search = 'q=east&filter=review';
    state.nodes = { network: [], nodes: [testNode({ active: false })] };
    const html = render(['nodes', JSON.stringify([2040, 'node-east'])]);
    expect(html).toContain('href="/new/nodes?q=east&amp;filter=review"');
    expect(html).toContain('Node-reported head');
    expect(html).not.toContain('href="/new/nodes?net=2040');
  });
});
