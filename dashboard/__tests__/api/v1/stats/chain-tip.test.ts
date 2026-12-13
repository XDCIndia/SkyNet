/**
 * GET /api/v1/stats/chain-tip — #913 closing item: the chain-level stalled
 * banner's ONLY new server-side signal. Deliberately UNGUARDED (no
 * first_seen_at freshness filter) — see the route's own doc comment for why
 * every existing client-visible tip source goes empty once a chain has been
 * stalled over an hour.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { GET } from '@/app/api/v1/stats/chain-tip/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

describe('GET /api/v1/stats/chain-tip', () => {
  beforeEach(() => {
    mockQuery.mockClear();
    mockQuery.mockResolvedValue([]);
  });

  it('rejects a request with no chainId without touching the DB', async () => {
    const req = createMockRequest('GET', '/api/v1/stats/chain-tip');
    const res = await GET(req);
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects a non-positive/garbage chainId without touching the DB', async () => {
    for (const bad of ['0', '-1', 'abc', '1.5']) {
      mockQuery.mockClear();
      const req = createMockRequest('GET', `/api/v1/stats/chain-tip?chainId=${bad}`);
      const res = await GET(req);
      expect(res.status).toBe(400);
      expect(mockQuery).not.toHaveBeenCalled();
    }
  });

  it('queries skynet.stats_blocks with no first_seen_at guard, scoped to the single chainId', async () => {
    mockQuery
      .mockResolvedValueOnce([
        { last_block_number: '329306', last_block_ts: '2026-07-29T10:58:45.241Z', historical_period_ms: '2000.5' },
      ])
      .mockResolvedValueOnce([]); // chain_tip fallback (memory-only chains)
    const req = createMockRequest('GET', '/api/v1/stats/chain-tip?chainId=5151');
    const res = await GET(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(mockQuery).toHaveBeenCalledTimes(2);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('FROM skynet.stats_blocks');
    expect(sql).not.toMatch(/first_seen_at/);
    expect(params).toEqual([5151]);
    const [tipSql, tipParams] = mockQuery.mock.calls[1];
    expect(tipSql).toContain('FROM skynet.chain_tip');
    expect(tipParams).toEqual([5151]);

    expect(json.success).toBe(true);
    expect(json.data).toEqual({
      chainId: 5151,
      lastBlockNumber: 329306,
      lastBlockTs: '2026-07-29T10:58:45.241Z',
      historicalPeriodMs: 2000.5,
    });
  });

  it('reports nulls (not an error) for a chain with zero stats_blocks rows', async () => {
    mockQuery
      .mockResolvedValueOnce([{ last_block_number: null, last_block_ts: null, historical_period_ms: null }])
      .mockResolvedValueOnce([]);
    const req = createMockRequest('GET', '/api/v1/stats/chain-tip?chainId=999999');
    const res = await GET(req);
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data).toEqual({
      chainId: 999999,
      lastBlockNumber: null,
      lastBlockTs: null,
      historicalPeriodMs: null,
    });
  });

  it('reports nulls when the query returns zero rows at all', async () => {
    mockQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const req = createMockRequest('GET', '/api/v1/stats/chain-tip?chainId=999999');
    const res = await GET(req);
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data.lastBlockNumber).toBeNull();
    expect(json.data.historicalPeriodMs).toBeNull();
  });

  it('returns a 500 JSON error (never throws) when the query rejects', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection reset'));
    const req = createMockRequest('GET', '/api/v1/stats/chain-tip?chainId=51');
    const res = await GET(req);
    expect(res.status).toBe(500);
    const json = await res.json();
    expect(json.success).toBe(false);
  });
});
