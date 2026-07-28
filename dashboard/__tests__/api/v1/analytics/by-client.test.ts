/**
 * Integration tests for GET /api/v1/analytics/by-client (#103).
 *
 * Per-client-software (geth/erigon/reth/besu/nethermind) comparison feed for
 * the /analytics "Performance by Client" section — sync speed, peer trends,
 * RPC latency percentiles and disk growth, bucketed the same way as the
 * sibling /api/v1/analytics route (#802's portable epoch-floor bucketing,
 * not the TimescaleDB-only time_bucket()).
 *
 * These tests mock @/lib/db (via lib/test-utils), so they verify response
 * shape, range handling and query-parameter wiring — not that the SQL is
 * valid against a real Postgres.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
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
  p50_latency_ms: 40,
  p95_latency_ms: 60,
  avg_disk_used_gb: 120.5,
  avg_disk_total_gb: 500,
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
    expect(queryText).toContain('JOIN skynet.nodes n ON n.id = nm.node_id');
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
});
