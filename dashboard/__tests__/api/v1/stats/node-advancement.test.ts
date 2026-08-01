/**
 * GET /api/v1/stats/node-advancement — #954 R1.
 *
 * Server-side half of the frozen/losing-ground/syncing fix: per-node
 * observed block-height advancement over a trailing window, from
 * skynet.node_metrics. Mirrors __tests__/api/v1/stats/node-baselines.test.ts's
 * shape/precedent.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { GET } from '@/app/api/v1/stats/node-advancement/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

describe('GET /api/v1/stats/node-advancement', () => {
  beforeEach(() => {
    mockQuery.mockClear();
    mockQuery.mockResolvedValue([]);
  });

  it('rejects a request with no chainIds without touching the DB', async () => {
    const req = createMockRequest('GET', '/api/v1/stats/node-advancement');
    const res = await GET(req);
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects chainIds that parse to nothing usable (garbage/negative/zero)', async () => {
    const req = createMockRequest('GET', '/api/v1/stats/node-advancement?chainIds=abc,-1,0');
    const res = await GET(req);
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('queries node_metrics via skynet.nodes, excludes the block_height=0 sentinel, and keys the response "${chainId}:${name}"', async () => {
    mockQuery.mockResolvedValueOnce([
      {
        name: 'xdclabs-fleet51-oldxdc-v2.7.1-stable-0648a96a-sync-135-181-117-109',
        chain_id: 51,
        delta_blocks: '25417785',
        window_seconds: '19640',
        bucket_count: 22,
      },
      {
        name: 'erigon-apothem',
        chain_id: 51,
        delta_blocks: '0',
        window_seconds: '86381',
        bucket_count: 96,
      },
    ]);

    const req = createMockRequest('GET', '/api/v1/stats/node-advancement?chainIds=51');
    const res = await GET(req);
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('FROM skynet.node_metrics');
    expect(sql).toContain('block_height > 0');
    expect(sql).toContain('JOIN skynet.nodes');
    expect(params[0]).toEqual([51]);

    const syncing = json.data.advancement['51:xdclabs-fleet51-oldxdc-v2.7.1-stable-0648a96a-sync-135-181-117-109'];
    expect(syncing).toEqual({ deltaBlocks: 25417785, windowSeconds: 19640, bucketCount: 22 });

    const frozen = json.data.advancement['51:erigon-apothem'];
    expect(frozen).toEqual({ deltaBlocks: 0, windowSeconds: 86381, bucketCount: 96 });
  });

  it('dedupes and caps chainIds, forwarding a clean int array to the query', async () => {
    const req = createMockRequest('GET', '/api/v1/stats/node-advancement?chainIds=50,50,51, 34093 ,notanumber');
    await GET(req);
    const [, params] = mockQuery.mock.calls[0];
    expect(params[0]).toEqual([50, 51, 34093]);
  });

  it('returns an empty advancement map (not an error) when no node has any node_metrics rows', async () => {
    mockQuery.mockResolvedValueOnce([]);
    const req = createMockRequest('GET', '/api/v1/stats/node-advancement?chainIds=5151');
    const res = await GET(req);
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data.advancement).toEqual({});
  });
});
