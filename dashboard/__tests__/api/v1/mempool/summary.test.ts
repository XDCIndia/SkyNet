import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/mempool/summary/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

describe('GET /api/v1/mempool/summary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns lifecycle summary with histogram and stuck sample', async () => {
    mockQuery
      // status counts
      .mockResolvedValueOnce([
        { status: 'pending', count: '12' },
        { status: 'stuck', count: '3' },
        { status: 'mined', count: '40' },
        { status: 'dropped', count: '2' },
      ])
      // open ages
      .mockResolvedValueOnce([{ age_ms: 30_000 }, { age_ms: 7_200_000 }])
      // stuck sample
      .mockResolvedValueOnce([
        { tx_hash: '0x' + 'a'.repeat(64), nonce: 7, gas_price_wei: '25000000000', age_sec: 900 },
      ])
      // last sample
      .mockResolvedValueOnce([{ last_sample_at: '2026-07-26T00:00:00.000Z' }]);

    const req = createMockRequest('GET', '/api/v1/mempool/summary?network=mainnet');
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.chainId).toBe(50);
    expect(data.data.open).toEqual({ pending: 12, stuck: 3 });
    expect(data.data.outcomes24h).toEqual({ mined: 40, dropped: 2 });
    expect(data.data.ageHistogram).toHaveLength(5);
    expect(data.data.ageHistogram[0]).toEqual({ label: '<1m', count: 1 });
    expect(data.data.ageHistogram[4]).toEqual({ label: '>1h', count: 1 });
    expect(data.data.oldestStuck).toHaveLength(1);
    expect(data.data.oldestStuck[0].ageSec).toBe(900);
    expect(data.data.lastSampleAt).toBe('2026-07-26T00:00:00.000Z');
  });

  it('maps apothem to chain 51', async () => {
    mockQuery
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ last_sample_at: null }]);

    const req = createMockRequest('GET', '/api/v1/mempool/summary?network=apothem');
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.network).toBe('apothem');
    expect(data.data.chainId).toBe(51);
    expect(data.data.open).toEqual({ pending: 0, stuck: 0 });
    // first query is filtered by the resolved chain id
    expect(mockQuery.mock.calls[0][1]).toEqual([51]);
  });

  it('rejects programmatic requests with an invalid API key', async () => {
    const req = createMockRequest('GET', '/api/v1/mempool/summary', {
      headers: { Authorization: 'Bearer wrong_key' },
    });
    const res = await GET(req);
    expect(res.status).toBe(401);
  });

  it('handles database errors gracefully', async () => {
    mockQuery.mockRejectedValue(new Error('DB connection failed'));

    const req = createMockRequest('GET', '/api/v1/mempool/summary');
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(500);
    expect(data.success).toBe(false);
    expect(data.error).toBeDefined();
  });
});
