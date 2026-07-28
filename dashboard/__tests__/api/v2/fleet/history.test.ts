/**
 * Regression tests for issue #803 — the `metricsQuery` CTE in
 * GET /api/v2/fleet/history used a `DISTINCT ON (b.bucket_end, nm.node_id)`
 * fed by a time-driven JOIN against skynet.node_metrics. Even after a prior
 * fix bounded the join with a 10-minute lookback (stopping the O(buckets x
 * table) timeout), the DISTINCT ON still had to sort every interim
 * (bucket, node, sample) row to de-duplicate — verified via
 * EXPLAIN (ANALYZE, BUFFERS) to spill a 79-104MB external merge sort.
 *
 * The fix drives the query from a LATERAL join instead: one indexed probe
 * per (bucket, node) via idx_metrics_node_time (node_id, collected_at DESC),
 * which needs no sort at all. These tests assert the query *shape* the
 * index can serve, not just a passing response, so a reintroduced
 * DISTINCT ON / time-driven join would fail here even though the endpoint
 * would still return 200.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v2/fleet/history/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const NODE_ID = '550e8400-e29b-41d4-a716-446655440000';

function emptyResult() {
  return { rows: [] };
}

describe('GET /api/v2/fleet/history (#803)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockResolvedValue(emptyResult());
  });

  it('drives latest_per_node from a LATERAL join, not a sorted DISTINCT ON', async () => {
    const req = createMockRequest(
      'GET',
      '/api/v2/fleet/history?start=2026-07-26T00:00:00.000Z&end=2026-07-27T00:00:00.000Z'
    );
    const res = await GET(req);
    expect(res.status).toBe(200);

    const [metricsSql] = mockQuery.mock.calls[0] as [string, unknown[]];
    // The whole point of the fix: no DISTINCT ON, no sort key over
    // (bucket, node, collected_at) — a LATERAL probe per (bucket, node)
    // that idx_metrics_node_time can serve directly.
    expect(metricsSql).not.toMatch(/DISTINCT\s+ON/i);
    expect(metricsSql).toContain('JOIN LATERAL');
    expect(metricsSql).toContain('ORDER BY collected_at DESC');
    expect(metricsSql).toContain('LIMIT 1');
    // Node-driven, not time-driven: candidate_nodes supplies the outer loop.
    expect(metricsSql).toContain('candidate_nodes');
    expect(metricsSql).toContain('CROSS JOIN candidate_nodes');
  });

  it('filters candidate_nodes by nodeIds instead of filtering nm.node_id post-join', async () => {
    const req = createMockRequest(
      'GET',
      `/api/v2/fleet/history?start=2026-07-26T00:00:00.000Z&end=2026-07-27T00:00:00.000Z&nodeIds=${NODE_ID}`
    );
    const res = await GET(req);
    expect(res.status).toBe(200);

    const [metricsSql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(metricsSql).toContain('WHERE id = ANY($3::uuid[])');
    expect(params).toEqual([
      new Date('2026-07-26T00:00:00.000Z'),
      new Date('2026-07-27T00:00:00.000Z'),
      [NODE_ID],
      15,
    ]);
  });

  it('still returns 400 for a bad range', async () => {
    const res = await GET(
      createMockRequest('GET', '/api/v2/fleet/history?start=not-a-date&end=2026-07-27T00:00:00.000Z')
    );
    expect(res.status).toBe(400);
  });
});
