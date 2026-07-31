/**
 * GET /api/v1/stats/dead-chains — #925 step 3: the chain board's "N chains
 * have history but no live nodes" disclosure needs a last-seen timestamp for
 * chains the main `nodes` payload already knows are dead (nodeCount === 0),
 * which `v_stats_network` does not carry. See the route's own doc comment
 * for why this is a standalone, unguarded aggregate rather than a change to
 * lib/stats-payload.ts.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { GET } from '@/app/api/v1/stats/dead-chains/route';
import { mockQuery } from '@/lib/test-utils';

describe('GET /api/v1/stats/dead-chains', () => {
  beforeEach(() => {
    mockQuery.mockClear();
  });

  it('queries skynet.nodes with no freshness guard, grouped by chain_id', async () => {
    mockQuery.mockResolvedValueOnce([
      { chain_id: 20250, last_seen: '2026-07-20T10:00:00.000Z' },
      { chain_id: 9821720740, last_seen: null },
    ]);
    const res = await GET();
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toContain('FROM skynet.nodes');
    expect(sql).not.toMatch(/last_seen\s*>=/);
    expect(sql).toContain('GROUP BY chain_id');

    expect(json.success).toBe(true);
    expect(json.data.lastSeenByChain).toEqual({
      '20250': '2026-07-20T10:00:00.000Z',
      '9821720740': null,
    });
  });

  it('reports an empty map (not an error) when the fleet table has zero rows', async () => {
    mockQuery.mockResolvedValueOnce([]);
    const res = await GET();
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.data.lastSeenByChain).toEqual({});
  });

  it('skips rows with a null chain_id rather than keying on "null"', async () => {
    mockQuery.mockResolvedValueOnce([{ chain_id: null, last_seen: '2026-07-20T10:00:00.000Z' }]);
    const res = await GET();
    const json = await res.json();
    expect(json.data.lastSeenByChain).toEqual({});
  });

  it('returns a 500 JSON error (never throws) when the query rejects', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection reset'));
    const res = await GET();
    expect(res.status).toBe(500);
    const json = await res.json();
    expect(json.success).toBe(false);
  });
});
