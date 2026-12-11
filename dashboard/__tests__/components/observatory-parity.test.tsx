import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import Observatory from '@/components/observatory/Observatory';
import type { StatsNodesPayload } from '@/lib/hooks/useWebSocket';
import type { ObservatoryView } from '@/lib/observatory-views';

vi.mock('@/lib/hooks/useWebSocket', () => ({
  useWebSocket: (initialData: unknown) => ({ nodes: initialData, blocks: null, lastNodesAt: null, connected: false, error: null, subscribe: vi.fn() }),
}));

const sample: StatsNodesPayload = {
  network: [],
  nodes: Array.from({ length: 13 }, (_, i) => ({
    name: `node-${i}`,
    chainId: 2040,
    network: 'chain-2040',
    ip: null,
    coinbase: null,
    clientType: 'geth',
    clientVersion: 'Geth/v1.17.0',
    blockNumber: 100,
    blockHash: null,
    peers: 5,
    pending: 0,
    gasPrice: null,
    latencyMs: i,
    active: true,
    syncing: false,
    mining: false,
    uptimePercent: 100,
    propagationMs: null,
    lastCommitted: null,
    lat: null,
    lng: null,
    country: 'IN',
  })),
};
const render = (view: ObservatoryView) => renderToStaticMarkup(<Observatory initialData={sample} initialScope={2040} initialView={view} />);

describe('published Observatory design parity', () => {
  it('exposes five focused destinations with source/search and retained versions', () => {
    const html = render('overview');
    expect(html).toContain('aria-label="Observatory views"');
    expect(html).toContain('Search nodes, networks and views');
    expect(html).toContain('title="View data source"');
    expect(html).toContain('href="/old"');
    expect(html).toContain('href="/v2"');
    expect(html).toContain('Fresh chain references');
    expect(html).toContain('data-obs-theme="light"');
    expect(html).not.toContain('<aside');
    expect(html).not.toContain('Illustrative preview');
  });
  it('keeps the overview compact and full node exploration separate', () => {
    const overview = render('overview'), nodes = render('nodes');
    expect(overview.match(/aria-label="Compare node-\d+"/g)).toHaveLength(6);
    expect(nodes.match(/aria-label="Compare node-\d+"/g)).toHaveLength(12);
    expect(overview).toContain('Every node. In the picture.');
    expect(nodes).not.toContain('Every node. In the picture.');
    expect(nodes).toContain('aria-sort="none"');
  });
  it('provides block evidence independently of the overview', () => {
    const html = render('blocks');
    expect(html).toContain('Waiting for measured recent blocks.');
    expect(html).toContain('Observed blocks for the selected chain.');
    expect(html).not.toContain('Every node. In the picture.');
  });
  it('explains client counts as reporting samples and keeps family exploration available', () => {
    const html = render('clients');
    expect(html).toContain('validator voting weight');
    expect(html).toContain('Inspect family');
    expect(html).not.toContain('Every node. In the picture.');
  });
  it('keeps unknown evidence separate from exceptions in the attention view', () => {
    const html = render('attention');
    expect(html).toContain('Unmeasured or ahead of reference');
    expect(html).toContain('Adjust thresholds');
    expect(html).toContain('Rules stay in this browser and send no notifications.');
    expect(html).not.toContain('Every node. In the picture.');
  });
});
