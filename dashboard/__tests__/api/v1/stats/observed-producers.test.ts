/**
 * GET /api/v1/stats/observed-producers — #942 part 1.
 *
 * Batch, per-chain observed-producer sets for the /stats node table's role
 * classification. Reuses lib/observed-chain-activity.ts's shared query
 * (max(number), then ONE ordered `SELECT number, miner ... ORDER BY number
 * DESC`) — the same query app/api/v1/stats/xdpos-panel/route.ts also uses,
 * per #942's "do not write a second producer query".
 *
 * Called for EVERY requested chain id, including those with a configured RPC
 * (50/51) — unlike xdpos-panel's observedProducers field, this route has no
 * hasConfiguredRpc gating at all.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { GET } from '@/app/api/v1/stats/observed-producers/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';
import { memDelPrefix } from '@/lib/cache';

describe('GET /api/v1/stats/observed-producers', () => {
  beforeEach(() => {
    mockQuery.mockClear();
    mockQuery.mockResolvedValue(undefined);
    memDelPrefix('xdpos-observed-activity:');
  });

  it('rejects a request with no chainIds without touching the DB', async () => {
    const req = createMockRequest('GET', '/api/v1/stats/observed-producers');
    const res = await GET(req);
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects chainIds that parse to nothing usable (garbage/negative/zero)', async () => {
    const req = createMockRequest('GET', '/api/v1/stats/observed-producers?chainIds=abc,-1,0');
    const res = await GET(req);
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns a Measured<ObservedProducerSet> per requested chain, keyed by chainId', async () => {
    // The route fetches every requested chain CONCURRENTLY (Promise.all), so
    // sequential mockResolvedValueOnce queuing would interleave across
    // chains non-deterministically — mock by the bound chainId param instead.
    mockQuery.mockImplementation(async (sql: string, params: unknown[]) => {
      const chainId = params[0];
      if (chainId === 747) {
        if (sql.includes('max(number)')) return { max: 16417 };
        return [
          { number: 16417, miner: '0x476ad27b00ab81391abf28d1df1e874880790763' },
          { number: 16416, miner: '0x951312719a8a501336ddd0fd2fdf4cd199733157' },
        ];
      }
      return undefined; // chain 999999: nothing recorded
    });

    const req = createMockRequest('GET', '/api/v1/stats/observed-producers?chainIds=747,999999');
    const res = await GET(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.producers['747'].measured).toBe(true);
    expect(json.data.producers['747'].value.producers).toHaveLength(2);
    expect(json.data.producers['999999'].measured).toBe(false);
    expect(json.data.producers['999999'].reason).toContain('999999');
  });

  it('is called for a chain WITH a configured RPC too (50) — no hasConfiguredRpc gating in this route', async () => {
    mockQuery
      .mockResolvedValueOnce({ max: 100 })
      .mockResolvedValueOnce([{ number: 100, miner: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }]);

    const req = createMockRequest('GET', '/api/v1/stats/observed-producers?chainIds=50');
    const res = await GET(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.producers['50'].measured).toBe(true);
    // Both queries ran (max + rows) — this route does not skip chain 50 the
    // way xdpos-panel's observedProducers field does.
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });

  it('reuses the SAME query as xdpos-panel — an ordered SELECT, never a second GROUP BY', async () => {
    mockQuery.mockResolvedValueOnce({ max: 100 }).mockResolvedValueOnce([]);

    const req = createMockRequest('GET', '/api/v1/stats/observed-producers?chainIds=747');
    await GET(req);

    const [rowsSql, rowsParams] = mockQuery.mock.calls[1]!;
    expect(rowsSql).toContain('ORDER BY number DESC');
    expect(rowsSql).not.toContain('GROUP BY');
    expect(rowsParams).toHaveLength(2);
  });

  it('caps at 50 distinct chain ids and de-duplicates', async () => {
    const many = Array.from({ length: 60 }, (_, i) => i + 1).join(',');
    const req = createMockRequest('GET', `/api/v1/stats/observed-producers?chainIds=${many},1,2`);
    const res = await GET(req);
    expect(res.status).toBe(200);
    // 60 distinct ids capped to 50 -> 50 chains * 2 queries each (max + rows,
    // both mocked to resolve undefined -> short-circuits after the max probe).
    expect(mockQuery).toHaveBeenCalledTimes(50);
  });
});
