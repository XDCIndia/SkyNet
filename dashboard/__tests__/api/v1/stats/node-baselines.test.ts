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

  // #957 (second instance): node-baselines was keyed by unmasked name but
  // the client looks it up by the masked anon WS name — Signal B's
  // own-baseline comparison never resolved for anonymous viewers for any
  // node whose name embeds its host IP. Fixed the same way node-advancement
  // (#958) was, via the shared buildMaskedKeyedMap helper.
  describe('#957 — masked-name keying', () => {
    it('also keys the response under the masked form of a name with an embedded IPv4', async () => {
      mockQuery.mockResolvedValueOnce([
        {
          name: 'xdc01-mainnet-snapfull-1.17.3-stable-02ebae0d-95.217.112.125',
          chain_id: 50,
          current_coverage: '0.95',
          current_propagation: '1900',
          baseline_coverage: '0.96',
          baseline_propagation: '1950',
          bucket_count: 88,
        },
      ]);

      const req = createMockRequest('GET', '/api/v1/stats/node-baselines?chainIds=50');
      const res = await GET(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      // Raw-name key: what an admin-token (unmasked-WS) viewer looks up.
      const rawEntry = json.data.baselines['50:xdc01-mainnet-snapfull-1.17.3-stable-02ebae0d-95.217.112.125'];
      expect(rawEntry.coverage).toEqual({ current: 0.95, baseline: 0.96, bucketCount: 88 });
      // Masked-name key: what an anonymous (masked-WS) viewer looks up — the
      // exact join #957 reports broken (second instance, after
      // node-advancement).
      const maskedEntry = json.data.baselines['50:xdc01-mainnet-snapfull-1.17.3-stable-02ebae0d-95.217.112.x'];
      expect(maskedEntry.coverage).toEqual({ current: 0.95, baseline: 0.96, bucketCount: 88 });
      expect(maskedEntry.propagation).toEqual({ current: 1900, baseline: 1950, bucketCount: 88 });
    });

    it('does not add a redundant masked entry when masking is a no-op (name has no embedded IP)', async () => {
      mockQuery.mockResolvedValueOnce([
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
      expect(Object.keys(json.data.baselines)).toEqual([
        '34093:xdclabs-v12-erigon-follow-follower-0x000000',
      ]);
    });

    it('drops BOTH keys — never merges — when two distinct raw names mask to the same key', async () => {
      mockQuery.mockResolvedValueOnce([
        {
          name: 'geth-apothem-167.235.13.113',
          chain_id: 51,
          current_coverage: '0.10',
          current_propagation: '100',
          baseline_coverage: '0.11',
          baseline_propagation: '110',
          bucket_count: 10,
        },
        {
          name: 'geth-apothem-167.235.13.9',
          chain_id: 51,
          current_coverage: '0.90',
          current_propagation: '900',
          baseline_coverage: '0.91',
          baseline_propagation: '910',
          bucket_count: 10,
        },
      ]);

      const req = createMockRequest('GET', '/api/v1/stats/node-baselines?chainIds=51');
      const res = await GET(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      // The colliding masked key must be absent entirely — never resolve to
      // either node's figures, and never a merged/averaged value.
      expect(json.data.baselines['51:geth-apothem-167.235.13.x']).toBeUndefined();
      // Each node's own raw-name key is unaffected.
      expect(json.data.baselines['51:geth-apothem-167.235.13.113'].coverage).toEqual({
        current: 0.1,
        baseline: 0.11,
        bucketCount: 10,
      });
      expect(json.data.baselines['51:geth-apothem-167.235.13.9'].coverage).toEqual({
        current: 0.9,
        baseline: 0.91,
        bucketCount: 10,
      });
    });

    it('drops a masked key that collides with a DIFFERENT node\'s raw name', async () => {
      mockQuery.mockResolvedValueOnce([
        // This node's raw name is already the literal masked form.
        {
          name: 'geth-mainnet-167.235.13.x',
          chain_id: 50,
          current_coverage: '0.5',
          current_propagation: '500',
          baseline_coverage: '0.5',
          baseline_propagation: '500',
          bucket_count: 10,
        },
        // A different node whose masked form collides with the above.
        {
          name: 'geth-mainnet-167.235.13.113',
          chain_id: 50,
          current_coverage: '0.7',
          current_propagation: '700',
          baseline_coverage: '0.7',
          baseline_propagation: '700',
          bucket_count: 10,
        },
      ]);

      const req = createMockRequest('GET', '/api/v1/stats/node-baselines?chainIds=50');
      const res = await GET(req);
      const json = await res.json();

      expect(res.status).toBe(200);
      // The shared key must never resolve to either node's figures.
      expect(json.data.baselines['50:geth-mainnet-167.235.13.x']).toBeUndefined();
      // The unambiguous raw-name key for the IP-suffixed node still works.
      expect(json.data.baselines['50:geth-mainnet-167.235.13.113'].coverage).toEqual({
        current: 0.7,
        baseline: 0.7,
        bucketCount: 10,
      });
    });
  });
});
