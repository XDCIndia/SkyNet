/**
 * Integration tests for GET /api/v1/executive/trends
 *
 * Real fleet-aggregate KPI history for the executive dashboard's
 * sparklines (issue #97) — total nodes, block height, sync %, and health
 * score, bucketed by day from skynet.network_health.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/executive/trends/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const ROW_1 = {
  date: '2026-07-20',
  total_nodes: 37,
  max_block_height: 59224419,
  avg_sync_percent: 100,
  health_score: 86,
};

const ROW_2 = {
  date: '2026-07-21',
  total_nodes: 38,
  max_block_height: 59260000,
  avg_sync_percent: 99.5,
  health_score: 88,
};

describe('GET /api/v1/executive/trends', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockReset();
    mockQuery.mockResolvedValue([]);
  });

  it('returns success:true with a nodes/height/sync/uptime series', async () => {
    mockQuery.mockResolvedValueOnce([ROW_1, ROW_2]);

    const req = createMockRequest('GET', '/api/v1/executive/trends');
    const res = await GET(req);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.days).toBe(7);
    expect(body.data.series).toEqual([
      { date: '2026-07-20', nodes: 37, height: 59224419, sync: 100, uptime: 86 },
      { date: '2026-07-21', nodes: 38, height: 59260000, sync: 99.5, uptime: 88 },
    ]);
  });

  it('is never seeded from Math.random/Math.sin-style synthesised data — only from queried rows', async () => {
    mockQuery.mockResolvedValueOnce([ROW_1]);
    const req = createMockRequest('GET', '/api/v1/executive/trends');
    const res = await GET(req);
    const body = await res.json();
    expect(body.data.series).toHaveLength(1);
    expect(body.data.series[0]).toMatchObject({ nodes: 37, height: 59224419 });
  });

  it('defaults days to 7 when the query param is absent', async () => {
    mockQuery.mockResolvedValueOnce([]);
    const req = createMockRequest('GET', '/api/v1/executive/trends');
    await GET(req);

    const [, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(params).toEqual([7]);
  });

  it('accepts a valid days override within range', async () => {
    mockQuery.mockResolvedValueOnce([]);
    const req = createMockRequest('GET', '/api/v1/executive/trends?days=14');
    const res = await GET(req);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.data.days).toBe(14);
    const [, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(params).toEqual([14]);
  });

  it('rejects a days value above the 30-day clamp with 400', async () => {
    const req = createMockRequest('GET', '/api/v1/executive/trends?days=31');
    const res = await GET(req);
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects a days value below 1 with 400', async () => {
    const req = createMockRequest('GET', '/api/v1/executive/trends?days=0');
    const res = await GET(req);
    expect(res.status).toBe(400);
  });

  it('clamps a non-numeric days value by falling back to validation failure', async () => {
    const req = createMockRequest('GET', '/api/v1/executive/trends?days=abc');
    const res = await GET(req);
    expect(res.status).toBe(400);
  });

  it('degrades gracefully with an empty series when network_health is missing', async () => {
    const err: any = new Error('relation "skynet.network_health" does not exist');
    err.code = '42P01';
    mockQuery.mockRejectedValueOnce(err);

    const req = createMockRequest('GET', '/api/v1/executive/trends');
    const res = await GET(req);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.series).toEqual([]);
  });

  it('rethrows unexpected database errors', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection terminated'));

    const req = createMockRequest('GET', '/api/v1/executive/trends');
    const res = await GET(req);
    expect(res.status).toBe(500);
  });

  it('returns an empty series when there are no rows in range', async () => {
    mockQuery.mockResolvedValueOnce([]);
    const req = createMockRequest('GET', '/api/v1/executive/trends');
    const res = await GET(req);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.series).toEqual([]);
  });
});
