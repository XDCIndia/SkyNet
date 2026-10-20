import { describe, it, expect, vi, beforeEach } from 'vitest';

const build = vi.fn();
vi.mock('@/lib/status-page', () => ({
  buildStatusPagePayload: (...a: unknown[]) => build(...a),
  STATUS_PAGE_CACHE_TTL_SECONDS: 30,
}));
vi.mock('@/lib/logger', () => ({ logger: { error: () => undefined, warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

import { GET, OPTIONS } from '@/app/api/v1/widget/status/route';

const payload = {
  generatedAt: '2026-10-20T00:00:00.000Z',
  overall: 'degraded_performance',
  networks: [{ network: 'mainnet', chainId: 50, name: 'XDC Mainnet', status: 'degraded_performance', components: [{ id: 'x', detail: 'secret-host' }] }],
  platform: { status: 'operational', components: [] },
};
const req = (q = '') => ({ nextUrl: new URL(`https://sn.test/api/v1/widget/status${q}`) }) as any;

describe('GET /api/v1/widget/status', () => {
  beforeEach(() => build.mockReset().mockResolvedValue(payload));

  it('returns fixed keys only, with CORS + cache headers', async () => {
    let res: any; try { res = await GET(req()); } catch (e: any) { console.log('STACK', e.stack); throw e; }
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Object.keys(body).sort()).toEqual(['networks', 'status', 'updated_at']);
    expect(body.networks).toEqual([{ network: 'mainnet', status: 'degraded_performance' }]);
    expect(JSON.stringify(body)).not.toContain('secret-host');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    expect(res.headers.get('cache-control')).toContain('max-age=30');
  });

  it('renders svg and html badges', async () => {
    const svg = await GET(req('?format=svg'));
    expect(svg.headers.get('content-type')).toContain('image/svg+xml');
    expect(await svg.text()).toContain('degraded');
    const html = await GET(req('?format=html'));
    expect(html.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(await html.text()).toContain('XDC network: degraded');
  });

  it('rejects unknown format and degrades to 503', async () => {
    expect((await GET(req('?format=xml'))).status).toBe(400);
    build.mockReset(); build.mockResolvedValue({ bad: true });
    const res = await GET(req());
    expect(res.status).toBe(503);
  });

  it('answers preflight', () => {
    const res = OPTIONS();
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-methods')).toBe('GET, HEAD, OPTIONS');
  });
});
