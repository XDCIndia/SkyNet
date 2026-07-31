/**
 * GET /api/v1/stats/node-baselines — #913 phase-3 wiring (#916).
 *
 * Only Signal B (per-node coverage/propagation vs its own 24h baseline)
 * lives server-side here; chain liveness/tip/period are built client-side
 * from data already on the WS payload (lib/stats-underperformance.ts
 * buildChainVerdictContext) and are NOT this route's concern.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { GET } from '@/app/api/v1/stats/node-baselines/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

describe('GET /api/v1/stats/node-baselines', () => {
  beforeEach(() => {
    mockQuery.mockClear();
    mockQuery.mockResolvedValue([]);
  });

  it('rejects a request with no chainIds without touching the DB', async () => {
    const req = createMockRequest('GET', '/api/v1/stats/node-baselines');
    const res = await GET(req);
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects chainIds that parse to nothing usable (garbage/negative/zero)', async () => {
    const req = createMockRequest('GET', '/api/v1/stats/node-baselines?chainIds=abc,-1,0');
    const res = await GET(req);
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('queries block_propagation via skynet.nodes and keys the response "${chainId}:${name}"', async () => {
    mockQuery.mockResolvedValueOnce([
      {
        name: 'xdclabs-v12-xone-prod-validator-0xcd0775',
        chain_id: 34093,
        current_coverage: '0.05',
        current_propagation: null,
        baseline_coverage: '0.92',
        baseline_propagation: '2100',
        bucket_count: 90,
      },
      {
        name: 'xdclabs-v12-erigon-follow-follower-0x000000',
        chain_id: 34093,
        current_coverage: '0.98',
        current_propagation: '2045',
        baseline_coverage: '0.97',
        baseline_propagation: '2050',
        bucket_count: 92,
      },
    ]);

    const req = createMockRequest('GET', '/api/v1/stats/node-baselines?chainIds=34093');
    const res = await GET(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('FROM skynet.block_propagation');
    expect(sql).toContain('FROM skynet.nodes');
    expect(params[0]).toEqual([34093]);

    const xone = json.data.baselines['34093:xdclabs-v12-xone-prod-validator-0xcd0775'];
    expect(xone.coverage).toEqual({ current: 0.05, baseline: 0.92, bucketCount: 90 });
    expect(xone.propagation).toEqual({ current: null, baseline: 2100, bucketCount: 90 });

    const erigon = json.data.baselines['34093:xdclabs-v12-erigon-follow-follower-0x000000'];
    expect(erigon.coverage.current).toBe(0.98);
    expect(erigon.propagation.current).toBe(2045);
  });

  it('dedupes and caps chainIds, forwarding a clean int array to the query', async () => {
    const req = createMockRequest('GET', '/api/v1/stats/node-baselines?chainIds=50,50,51, 34093 ,notanumber');
    await GET(req);
    const [, params] = mockQuery.mock.calls[0];
    expect(params[0]).toEqual([50, 51, 34093]);
  });

  it('returns an empty baselines map (not an error) when no node has any block_propagation rows', async () => {
    mockQuery.mockResolvedValueOnce([]);
    const req = createMockRequest('GET', '/api/v1/stats/node-baselines?chainIds=5151');
    const res = await GET(req);
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data.baselines).toEqual({});
  });
});
