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

  // #957: node-advancement keyed by unmasked name but the client looks it up
  // by the masked anon WS name — frozen/syncing state never resolved for any
  // node whose name embeds its host IP.
  describe('#957 — masked-name keying', () => {
    it('also keys the response under the masked form of a name with an embedded IPv4', async () => {
      mockQuery.mockResolvedValueOnce([
        {
          name: 'geth-mainnet-167.235.13.113',
          chain_id: 50,
          delta_blocks: '727808',
          window_seconds: '86383',
          bucket_count: 97,
        },
      ]);

      const req = createMockRequest('GET', '/api/v1/stats/node-advancement?chainIds=50');
      const res = await GET(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      // Raw-name key: what an admin-token (unmasked-WS) viewer looks up.
      expect(json.data.advancement['50:geth-mainnet-167.235.13.113']).toEqual({
        deltaBlocks: 727808,
        windowSeconds: 86383,
        bucketCount: 97,
      });
      // Masked-name key: what an anonymous (masked-WS) viewer looks up —
      // the exact join #957 reports broken.
      expect(json.data.advancement['50:geth-mainnet-167.235.13.x']).toEqual({
        deltaBlocks: 727808,
        windowSeconds: 86383,
        bucketCount: 97,
      });
    });

    it('does not add a redundant masked entry when masking is a no-op (name has no embedded IP)', async () => {
      mockQuery.mockResolvedValueOnce([
        { name: 'erigon-apothem', chain_id: 51, delta_blocks: '0', window_seconds: '86381', bucket_count: 96 },
      ]);
      const req = createMockRequest('GET', '/api/v1/stats/node-advancement?chainIds=51');
      const res = await GET(req);
      const json = await res.json();
      expect(Object.keys(json.data.advancement)).toEqual(['51:erigon-apothem']);
    });

    it('drops BOTH keys — never merges — when two distinct raw names mask to the same key', async () => {
      mockQuery.mockResolvedValueOnce([
        {
          name: 'geth-apothem-167.235.13.113',
          chain_id: 51,
          delta_blocks: '100000',
          window_seconds: '3600',
          bucket_count: 10,
        },
        {
          name: 'geth-apothem-167.235.13.9',
          chain_id: 51,
          delta_blocks: '999999',
          window_seconds: '3600',
          bucket_count: 10,
        },
      ]);

      const req = createMockRequest('GET', '/api/v1/stats/node-advancement?chainIds=51');
      const res = await GET(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      // The colliding masked key must be absent entirely — never resolve to
      // either node's figures, and never a merged/averaged value.
      expect(json.data.advancement['51:geth-apothem-167.235.13.x']).toBeUndefined();
      // Each node's own raw-name key is unaffected — an admin-token viewer
      // (who joins on the raw name) still gets a correct, unambiguous
      // reading for whichever node they're actually looking at.
      expect(json.data.advancement['51:geth-apothem-167.235.13.113']).toEqual({
        deltaBlocks: 100000,
        windowSeconds: 3600,
        bucketCount: 10,
      });
      expect(json.data.advancement['51:geth-apothem-167.235.13.9']).toEqual({
        deltaBlocks: 999999,
        windowSeconds: 3600,
        bucketCount: 10,
      });
    });

    it('drops a masked key that collides with a DIFFERENT node\'s raw name', async () => {
      mockQuery.mockResolvedValueOnce([
        // This node's raw name is already the literal masked form.
        { name: 'geth-mainnet-167.235.13.x', chain_id: 50, delta_blocks: '1', window_seconds: '3600', bucket_count: 10 },
        // A different node whose masked form collides with the above.
        { name: 'geth-mainnet-167.235.13.113', chain_id: 50, delta_blocks: '2', window_seconds: '3600', bucket_count: 10 },
      ]);

      const req = createMockRequest('GET', '/api/v1/stats/node-advancement?chainIds=50');
      const res = await GET(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      // The shared key must never resolve to either node's figures.
      expect(json.data.advancement['50:geth-mainnet-167.235.13.x']).toBeUndefined();
      // The unambiguous raw-name key for the IP-suffixed node still works.
      expect(json.data.advancement['50:geth-mainnet-167.235.13.113']).toEqual({
        deltaBlocks: 2,
        windowSeconds: 3600,
        bucketCount: 10,
      });
    });
  });
});
