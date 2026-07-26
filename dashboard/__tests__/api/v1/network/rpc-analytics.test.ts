import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/network/rpc-analytics/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const baseRow = {
  endpoint_url: 'https://rpc.xdc.org',
  region: 'local',
  method: 'eth_blockNumber',
  ts: new Date('2026-07-26T00:00:00Z'),
  latency_ms: 120,
  ok: true,
  error: null,
  block_number: 9000000,
};

describe('GET /api/v1/network/rpc-analytics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns per-method stats and totals for the default 24h window', async () => {
    mockQuery.mockResolvedValueOnce([
      baseRow,
      {
        ...baseRow,
        method: 'eth_chainId',
        ts: new Date('2026-07-26T00:01:00Z'),
        latency_ms: 60,
        block_number: null,
      },
      {
        ...baseRow,
        method: 'eth_gasPrice',
        ts: new Date('2026-07-26T00:02:00Z'),
        latency_ms: null,
        ok: false,
        error: 'HTTP 429',
        block_number: null,
      },
    ]);

    const req = createMockRequest('GET', '/api/v1/network/rpc-analytics', {
      headers: { 'x-dashboard-read': '1' },
    });

    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.window).toBe('24h');
    expect(data.data.storageReady).toBe(true);
    expect(data.data.taxonomy).toContain('rate_limit');

    expect(data.data.methods).toHaveLength(3);
    const gasPrice = data.data.methods.find((m: any) => m.method === 'eth_gasPrice');
    expect(gasPrice.errorCount).toBe(1);
    expect(gasPrice.errorsByClass.rate_limit).toBe(1);
    expect(gasPrice.lastErrorClass).toBe('rate_limit');

    const blockNumber = data.data.totals.find((t: any) => t.method === 'eth_blockNumber');
    expect(blockNumber.total).toBe(1);
    expect(blockNumber.okCount).toBe(1);
    expect(blockNumber.p50LatencyMs).toBe(120);
  });

  it('rejects an invalid window', async () => {
    const req = createMockRequest('GET', '/api/v1/network/rpc-analytics?window=5m', {
      headers: { 'x-dashboard-read': '1' },
    });

    const res = await GET(req);
    expect(res.status).toBe(400);
  });

  it('rejects a malformed method filter', async () => {
    const req = createMockRequest(
      'GET',
      '/api/v1/network/rpc-analytics?method=eth_%3BDROP%20TABLE',
      { headers: { 'x-dashboard-read': '1' } }
    );

    const res = await GET(req);
    expect(res.status).toBe(400);
  });

  it('rejects a malformed endpoint filter', async () => {
    const req = createMockRequest(
      'GET',
      '/api/v1/network/rpc-analytics?endpoint=javascript:alert(1)',
      { headers: { 'x-dashboard-read': '1' } }
    );

    const res = await GET(req);
    expect(res.status).toBe(400);
  });

  it('filters by method and endpoint when provided', async () => {
    mockQuery.mockResolvedValueOnce([]);

    const req = createMockRequest(
      'GET',
      '/api/v1/network/rpc-analytics?window=1h&method=eth_chainId&endpoint=https%3A%2F%2Frpc.xdc.org',
      { headers: { 'x-dashboard-read': '1' } }
    );

    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.window).toBe('1h');
    expect(mockQuery).toHaveBeenCalledWith(expect.any(String), [
      '1 hour',
      'eth_chainId',
      'https://rpc.xdc.org',
    ]);
    expect(data.data.methods).toEqual([]);
    expect(data.data.totals).toEqual([]);
  });

  it('degrades gracefully when the probe table does not exist yet', async () => {
    mockQuery.mockRejectedValueOnce(
      new Error('relation "skynet.rpc_probe_results" does not exist')
    );

    const req = createMockRequest('GET', '/api/v1/network/rpc-analytics', {
      headers: { 'x-dashboard-read': '1' },
    });

    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.storageReady).toBe(false);
    expect(data.data.methods).toEqual([]);
    expect(data.data.totals).toEqual([]);
  });
});
