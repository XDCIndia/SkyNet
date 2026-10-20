/**
 * Integration tests for GET /api/v1/analytics/by-client (#103, #854).
 *
 * Per-client-software (geth/erigon/reth/besu/nethermind) comparison feed for
 * the /analytics "Performance by Client" section — sync speed, peer trends,
 * RPC latency percentiles and disk usage, bucketed the same way as the
 * sibling /api/v1/analytics route (#802's portable epoch-floor bucketing,
 * not the TimescaleDB-only time_bucket()).
 *
 * #854: this route used to GROUP BY (bucket, client_type) directly over raw
 * skynet.node_metrics, which spilled an external merge sort to disk at every
 * range. It now UNIONs the skynet.node_metrics_hourly rollup (older portion)
 * with a raw tail bounded to just the still-unrolled data (#804 shape — see
 * fleet/status/route.ts's peak_metrics CTE), pre-aggregated to one row per
 * (bucket, node) before any percentile_cont or outer GROUP BY. The response
 * shape changed as part of that fix: p50/p95_latency_ms → p50/p95_node_
 * latency_ms (percentile across nodes' own averages, not raw samples) and
 * avg_disk_used_gb/avg_disk_total_gb → avg_disk_percent (the rollup has no
 * per-node disk GB column). See the route's own doc comment for the full
 * rationale.
 *
 * These tests mock @/lib/db (via lib/test-utils), so they verify response
 * shape, range handling and query-parameter wiring — not that the SQL is
 * valid against a real Postgres (that was verified separately with
 * EXPLAIN (ANALYZE, BUFFERS) against production, read-only, for the #854 PR).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { V1_ANALYTICS_BY_CLIENT_SQL } from '@/lib/db/queries/node-metrics';
import { GET } from '@/app/api/v1/analytics/by-client/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const ROW = {
  time: new Date('2026-07-27T12:00:00Z'),
  client_type: 'geth',
  min_block: 1000,
  max_block: 1010,
  avg_peers: 8.5,
  min_peers: 6,
  avg_latency_ms: 42.1,
  p50_node_latency_ms: 40,
  p95_node_latency_ms: 60,
  avg_disk_percent: 62.3,
  node_count: '2',
};

describe('GET /api/v1/analytics/by-client', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockReset();
  });

  it('returns success:true with the expected response shape', async () => {
    mockQuery.mockResolvedValueOnce([ROW]);

    const req = createMockRequest('GET', '/api/v1/analytics/by-client?range=24h');
    const res = await GET(req);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({ range: '24h', interval: '1 hour', bucketSeconds: 3600 });
    expect(body.data.timeseries).toEqual([{ ...ROW, time: ROW.time.toISOString() }]);
  });

  it('defaults to range=24h when omitted', async () => {
    mockQuery.mockResolvedValueOnce([]);
    const req = createMockRequest('GET', '/api/v1/analytics/by-client');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.range).toBe('24h');
  });

  const RANGE_EXPECTATIONS: Record<string, { interval: string; bucketSeconds: number; sqlInterval: string }> = {
    '24h': { interval: '1 hour', bucketSeconds: 3600, sqlInterval: '24 hours' },
    '7d': { interval: '6 hours', bucketSeconds: 6 * 3600, sqlInterval: '7 days' },
    '30d': { interval: '1 day', bucketSeconds: 24 * 3600, sqlInterval: '30 days' },
    '90d': { interval: '3 days', bucketSeconds: 3 * 24 * 3600, sqlInterval: '90 days' },
  };

  for (const [range, expected] of Object.entries(RANGE_EXPECTATIONS)) {
    it(`buckets range=${range} as "${expected.interval}" (${expected.bucketSeconds}s)`, async () => {
      mockQuery.mockResolvedValueOnce([]);
      const req = createMockRequest('GET', `/api/v1/analytics/by-client?range=${range}`);
      const res = await GET(req);
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.data.interval).toBe(expected.interval);
      expect(body.data.range).toBe(range);

      const [queryText, queryParams] = mockQuery.mock.calls[0] as [string, unknown[]];
      expect(queryText).not.toContain('time_bucket(');
      expect(queryParams[0]).toBe(expected.sqlInterval);
      expect(queryParams[1]).toBe(expected.bucketSeconds);
    });
  }

  it('rejects an invalid range with a non-200 response', async () => {
    const req = createMockRequest('GET', '/api/v1/analytics/by-client?range=1y');
    const res = await GET(req);
    expect(res.status).not.toBe(200);
  });

  it('groups by client_type and joins nodes for the client mapping', async () => {
    mockQuery.mockResolvedValueOnce([]);
    const req = createMockRequest('GET', '/api/v1/analytics/by-client?range=7d');
    await GET(req);
    const [queryText] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(queryText).toContain('JOIN skynet.nodes n ON n.id = nb.node_id');
    expect(queryText).toContain('client_type');
    expect(queryText).toContain('percentile_cont(0.5)');
    expect(queryText).toContain('percentile_cont(0.95)');
  });

  it('returns an empty timeseries with 200 when there are no rows in range', async () => {
    mockQuery.mockResolvedValueOnce([]);
    const req = createMockRequest('GET', '/api/v1/analytics/by-client?range=90d');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.timeseries).toEqual([]);
  });

  // ─────────────────────────────────────────────────────────────
  // #854 query-shape guard: the whole point of this fix is that the plan
  // never sorts raw node_metrics rows. We can't run EXPLAIN against a mocked
  // DB, so — in the style of the migration guard in __tests__/lib/sla.test.ts
  // — pin the static SQL shape that makes that true: the rollup UNION is
  // present, percentile_cont orders by the pre-aggregated per-(bucket,node)
  // CTE column rather than a raw table column, and the raw side is grouped
  // (never a bare GROUP BY over the whole requested range).
  // ─────────────────────────────────────────────────────────────
  describe('#854 — no external-merge-sort query shape', () => {
    // #1118 moved the route's SQL into lib/db/queries/node-metrics.ts; assert on
    // the rendered query (with a stand-in bucket expression) instead of the
    // route file, which now only references the constant.
    const routeSource = V1_ANALYTICS_BY_CLIENT_SQL((col) => `date_trunc('hour', ${col})`);

    it('UNIONs the node_metrics_hourly rollup with a bounded raw tail (#804 shape)', () => {
      expect(routeSource).toContain('FROM skynet.node_metrics_hourly h');
      expect(routeSource).toContain('UNION ALL');
      // Raw tail is bounded to what's newer than the newest completed rollup
      // bucket — never the full requested range.
      expect(routeSource).toMatch(
        /collected_at > COALESCE\(\(SELECT MAX\(bucket\) FROM skynet\.node_metrics_hourly\)/
      );
    });

    it('never runs percentile_cont ordered by a raw node_metrics column', () => {
      // The only percentile_cont calls order by the CTE's pre-aggregated
      // per-node column (nb.avg_rpc_latency_ms), not nm.rpc_latency_ms —
      // ordering by the latter is exactly what sorted every raw row and
      // spilled to disk before this fix.
      const percentileCalls = [...routeSource.matchAll(/percentile_cont\([^)]*\)\s+WITHIN GROUP\s*\(ORDER BY ([^)]+)\)/g)];
      expect(percentileCalls.length).toBeGreaterThanOrEqual(2);
      for (const match of percentileCalls) {
        expect(match[1]).toContain('nb.avg_rpc_latency_ms');
        expect(match[1]).not.toContain('nm.rpc_latency_ms');
      }
    });

    it('pre-aggregates the raw tail to one row per (bucket, node) before the outer query', () => {
      // GROUP BY 1, nm.node_id inside the raw-tail branch — never a bare
      // SELECT ... FROM node_metrics GROUP BY bucket, client_type.
      expect(routeSource).toMatch(/GROUP BY 1, nm\.node_id/);
    });

    it('response fields are honest about the #854 semantics change', () => {
      // Renamed rather than left ambiguous: percentile across nodes' own
      // averages, and a disk field the rollup can actually answer.
      expect(routeSource).toContain('as p50_node_latency_ms');
      expect(routeSource).toContain('as p95_node_latency_ms');
      expect(routeSource).toContain('as avg_disk_percent');
      // The old GB fields are gone as SELECT column aliases (mentions in doc
      // comments explaining the #854 rename are expected and fine).
      expect(routeSource).not.toContain('as avg_disk_used_gb');
      expect(routeSource).not.toContain('as avg_disk_total_gb');
    });
  });
});
