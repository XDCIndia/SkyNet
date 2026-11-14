import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import Observatory from '../../components/observatory/Observatory';

vi.mock('@/lib/hooks/useWebSocket', () => ({
  useWebSocket: (initialData: unknown) => ({
    nodes: initialData, blocks: null, lastNodesAt: null, connected: false,
    error: null, subscribe: vi.fn(),
  }),
}));

describe('XDC observatory server rendering', () => {
  it('uses the repository’s official XDC branding and keeps existing stats reachable', () => {
    const html = renderToStaticMarkup(<Observatory initialData={null} initialScope="all" />);
    expect(html).toContain('alt="XDC Network"');
    expect(html).toContain('xdc-network-logo.svg');
    expect(html).toContain('xdc-network-logo-white.svg');
    expect(html).toContain('XDC SKYNET');
    expect(html).toContain('href="/stats"');
    expect(html).toContain('aria-label="SkyNet UX versions"');
    expect(html).toContain('href="/v2"');
    expect(html).toContain('href="/old"');
    expect(html).toContain('href="/pages"');
    expect(html).not.toContain('chatgpt.site');
    expect(html).not.toContain('<iframe');
  });

  it('labels Net2040 as a private test chain and never fabricates a healthy empty fleet', () => {
    const html = renderToStaticMarkup(<Observatory initialData={null} initialScope={2040} />);
    expect(html).toContain('XDC Net2040');
    expect(html).toContain('Private test chain');
    expect(html).toContain('not XDC Mainnet');
    expect(html).toContain('Waiting for reporting nodes.');
    expect(html).toContain('Waiting for measured block samples.');
    expect(html).toContain('href="/stats?net=2040"');
  });

  it('keeps Mainnet and Apothem identity distinct', () => {
    const mainnet = renderToStaticMarkup(<Observatory initialData={null} initialScope={50} />);
    const apothem = renderToStaticMarkup(<Observatory initialData={null} initialScope={51} />);
    expect(mainnet).toContain('Chain 50');
    expect(mainnet).toContain('XDC public mainnet');
    expect(apothem).toContain('Chain 51');
    expect(apothem).toContain('Apothem public testnet · TXDC');
  });
});
