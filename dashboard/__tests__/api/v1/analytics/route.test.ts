/**
 * Integration tests for GET /api/v1/analytics (#802)
 *
 * The route previously called the TimescaleDB-only `time_bucket()` SQL
 * function, which 500'd on every request because this database has no
 * TimescaleDB extension installed (migrations/021_timescaledb.up.sql is a
 * documented no-op without it). The fix replaces `time_bucket()` with a
 * portable epoch-floor bucketing expression that works on any Postgres.
 *
 * These tests mock @/lib/db (via lib/test-utils), so they cannot by
 * themselves prove the SQL is valid against a real Postgres — that was
 * verified separately with `psql` against the live (non-TimescaleDB)
 * database. What they do cover: response shape, all 7 metrics x all 4
 * ranges, nodeId filtering, and a hard regression guard that `time_bucket(`
 * never reappears in the query text or anywhere under app/ or lib/.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { GET } from '@/app/api/v1/analytics/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const TIMESERIES_ROW = {
  time: new Date('2026-07-27T12:00:00Z'),
  nodeId: '11111111-1111-1111-1111-111111111111',
  uptime_pct: 99.5,
};

const SUMMARY_ROW = {
  node_count: '3',
  earliest: new Date('2026-07-26T12:00:00Z'),
  latest: new Date('2026-07-27T18:00:00Z'),
  total_metrics: '4200',
};

function mockAnalyticsQueries(timeseries: object[] = [TIMESERIES_ROW], summary: object = SUMMARY_ROW) {
  mockQuery
    .mockResolvedValueOnce(timeseries) // main bucketed query
    .mockResolvedValueOnce([summary]); // summary query
}

describe('GET /api/v1/analytics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockReset();
  });

  // -------------------------------------------------------------------------
  // Happy path shape
  // -------------------------------------------------------------------------

  it('returns success:true with the expected response shape', async () => {
    mockAnalyticsQueries();

    const req = createMockRequest('GET', '/api/v1/analytics?range=24h&metric=uptime');
    const res = await GET(req);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({
      metric: 'uptime',
      range: '24h',
      interval: '1 hour',
    });
    expect(Array.isArray(body.data.timeseries)).toBe(true);
    expect(body.data.timeseries).toHaveLength(1);
    expect(body.data.summary).toEqual({
      nodeCount: 3,
      earliest: SUMMARY_ROW.earliest.toISOString(),
      latest: SUMMARY_ROW.latest.toISOString(),
      totalMetrics: 4200,
    });
  });

  it('defaults to range=24h and metric=uptime when omitted', async () => {
    mockAnalyticsQueries();
    const req = createMockRequest('GET', '/api/v1/analytics');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.range).toBe('24h');
    expect(body.data.metric).toBe('uptime');
  });

  // -------------------------------------------------------------------------
  // Every supported range: correct interval label + bucket-seconds param
  // -------------------------------------------------------------------------

  const RANGE_EXPECTATIONS: Record<string, { interval: string; bucketSeconds: number; sqlInterval: string }> = {
    '24h': { interval: '1 hour', bucketSeconds: 3600, sqlInterval: '24 hours' },
    '7d': { interval: '6 hours', bucketSeconds: 6 * 3600, sqlInterval: '7 days' },
    '30d': { interval: '1 day', bucketSeconds: 24 * 3600, sqlInterval: '30 days' },
    '90d': { interval: '3 days', bucketSeconds: 3 * 24 * 3600, sqlInterval: '90 days' },
  };

  for (const [range, expected] of Object.entries(RANGE_EXPECTATIONS)) {
    it(`buckets range=${range} as "${expected.interval}" (${expected.bucketSeconds}s) without time_bucket()`, async () => {
      mockAnalyticsQueries();
      const req = createMockRequest('GET', `/api/v1/analytics?range=${range}&metric=peers`);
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

  // -------------------------------------------------------------------------
  // Every supported metric: 200 + no time_bucket() in the generated SQL
  // -------------------------------------------------------------------------

  const METRICS = ['uptime', 'peers', 'blocks', 'latency', 'cpu', 'memory', 'disk'];

  for (const metric of METRICS) {
    it(`metric=${metric} returns 200 and its query never calls time_bucket()`, async () => {
      mockAnalyticsQueries();
      const req = createMockRequest('GET', `/api/v1/analytics?range=24h&metric=${metric}`);
      const res = await GET(req);
      expect(res.status).toBe(200);

      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.data.metric).toBe(metric);

      const [queryText] = mockQuery.mock.calls[0] as [string, unknown[]];
      expect(queryText).not.toContain('time_bucket(');
      // Uses the portable epoch-floor bucketing expression instead.
      expect(queryText).toContain('extract(epoch from collected_at)');
      expect(queryText).toContain('to_timestamp(');
    });
  }

  // -------------------------------------------------------------------------
  // nodeId filtering
  // -------------------------------------------------------------------------

  it('filters by nodeId when provided, appending it as the 3rd query param', async () => {
    mockAnalyticsQueries();
    const nodeId = '22222222-2222-2222-2222-222222222222';
    const req = createMockRequest('GET', `/api/v1/analytics?range=24h&metric=cpu&nodeId=${nodeId}`);
    const res = await GET(req);
    expect(res.status).toBe(200);

    const [queryText, queryParams] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(queryText).toContain('node_id = $3');
    expect(queryParams[2]).toBe(nodeId);
  });

  it('rejects a malformed nodeId with a non-200 response', async () => {
    const req = createMockRequest('GET', '/api/v1/analytics?nodeId=not-a-uuid');
    const res = await GET(req);
    expect(res.status).not.toBe(200);
  });

  // -------------------------------------------------------------------------
  // Empty data degrades gracefully (no rows in range) rather than 500ing
  // -------------------------------------------------------------------------

  it('returns an empty timeseries with 200 when there are no rows in range', async () => {
    mockAnalyticsQueries([], { node_count: '0', earliest: null, latest: null, total_metrics: '0' });
    const req = createMockRequest('GET', '/api/v1/analytics?range=90d&metric=disk');
    const res = await GET(req);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.timeseries).toEqual([]);
    expect(body.data.summary.nodeCount).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Regression guard (#802): time_bucket() must never come back.
  // -------------------------------------------------------------------------

  describe('regression guard', () => {
    const APP_DIR = path.resolve(__dirname, '../../../../app');
    const LIB_DIR = path.resolve(__dirname, '../../../../lib');

    function collectTsFiles(dir: string): string[] {
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          out.push(...collectTsFiles(full));
        } else if (/\.(ts|tsx)$/.test(entry.name)) {
          out.push(full);
        }
      }
      return out;
    }

    it('never references the TimescaleDB-only time_bucket() function anywhere under app/ or lib/', () => {
      const offenders: string[] = [];
      for (const file of [...collectTsFiles(APP_DIR), ...collectTsFiles(LIB_DIR)]) {
        const source = fs.readFileSync(file, 'utf8');
        if (/\btime_bucket\s*\(/.test(source)) {
          offenders.push(path.relative(process.cwd(), file));
        }
      }
      expect(offenders).toEqual([]);
    });
  });
});
