import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/network/rpc-health/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

describe('GET /api/v1/network/rpc-health', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns per-endpoint aggregates for the default 24h window', async () => {
    mockQuery.mockResolvedValueOnce([
      {
        endpoint_url: 'https://rpc.xdc.org',
        region: 'local',
        method: 'eth_blockNumber',
        ts: new Date('2026-07-26T00:00:00Z'),
        latency_ms: 120,
        ok: true,
        error: null,
        block_number: 9000000,
      },
      {
        endpoint_url: 'https://rpc.xdc.org',
        region: 'local',
        method: 'eth_blockNumber',
        ts: new Date('2026-07-26T00:01:00Z'),
        latency_ms: null,
        ok: false,
        error: 'HTTP 502',
        block_number: null,
      },
    ]);

    const req = createMockRequest('GET', '/api/v1/network/rpc-health', {
      headers: { 'x-dashboard-read': '1' },
    });

    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.window).toBe('24h');
    expect(data.data.storageReady).toBe(true);

    const probed = data.data.endpoints.find(
      (e: any) => e.endpointUrl === 'https://rpc.xdc.org'
    );
    expect(probed.available).toBe(true);
    expect(probed.total).toBe(2);
    expect(probed.okCount).toBe(1);
    expect(probed.uptimePct).toBe(50);
    expect(probed.p50LatencyMs).toBe(120);
    expect(probed.lastOk).toBe(false);
    expect(probed.lastError).toBe('HTTP 502');

    // Configured endpoints with no data are still reported as unavailable
    const unprobed = data.data.endpoints.filter((e: any) => !e.available);
    expect(unprobed.length).toBeGreaterThan(0);
  });

  it('rejects an invalid window', async () => {
    const req = createMockRequest('GET', '/api/v1/network/rpc-health?window=5m', {
      headers: { 'x-dashboard-read': '1' },
    });

    const res = await GET(req);
    expect(res.status).toBe(400);
  });

  it('rejects a malformed endpoint filter', async () => {
    const req = createMockRequest('GET', '/api/v1/network/rpc-health?endpoint=javascript:alert(1)', {
      headers: { 'x-dashboard-read': '1' },
    });

    const res = await GET(req);
    expect(res.status).toBe(400);
  });

  it('filters by endpoint when provided', async () => {
    mockQuery.mockResolvedValueOnce([]);

    const req = createMockRequest(
      'GET',
      '/api/v1/network/rpc-health?window=1h&endpoint=https%3A%2F%2Frpc.xdc.org',
      { headers: { 'x-dashboard-read': '1' } }
    );

    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.window).toBe('1h');
    expect(mockQuery).toHaveBeenCalledWith(expect.any(String), [
      '1 hour',
      'https://rpc.xdc.org',
    ]);
    // only the requested endpoint is merged in
    expect(data.data.endpoints).toHaveLength(1);
    expect(data.data.endpoints[0].endpointUrl).toBe('https://rpc.xdc.org');
    expect(data.data.endpoints[0].available).toBe(false);
  });

  it('degrades gracefully when the probe table does not exist yet', async () => {
    mockQuery.mockRejectedValueOnce(
      new Error('relation "skynet.rpc_probe_results" does not exist')
    );

    const req = createMockRequest('GET', '/api/v1/network/rpc-health', {
      headers: { 'x-dashboard-read': '1' },
    });

    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.storageReady).toBe(false);
    expect(data.data.endpoints.length).toBeGreaterThan(0);
    expect(data.data.endpoints.every((e: any) => !e.available)).toBe(true);
  });
});
