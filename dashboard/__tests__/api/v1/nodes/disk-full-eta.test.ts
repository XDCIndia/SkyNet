/**
 * Tests for GET /api/v1/nodes/[id]/disk-full-eta (#426, ADR-004)
 *
 * DB is mocked via lib/test-utils; the metric rows form synthetic disk_percent
 * series so the forecaster's verdict can be asserted end-to-end through the
 * route handler.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/nodes/[id]/disk-full-eta/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const NODE_ID = 'a1b2c3d4-0000-0000-0000-000000000042';
const MIN = 60_000;
const HOUR = 3_600_000;

function makeParams(id: string) {
  return { params: Promise.resolve({ id }) } as any;
}

/** disk_percent rising linearly from `startPct` to `endPct` over `hours`, 5-min cadence. */
function risingMetricRows(startPct: number, endPct: number, hours: number) {
  const now = Date.now();
  const durationMs = hours * HOUR;
  const start = now - durationMs;
  const rows = [];
  for (let t = start; t <= now; t += 5 * MIN) {
    const f = (t - start) / durationMs;
    rows.push({
      disk_percent: startPct + (endPct - startPct) * f,
      collected_at: new Date(t).toISOString(),
    });
  }
  return rows;
}

describe('GET /api/v1/nodes/[id]/disk-full-eta', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockReset();
  });

  it('rejects a non-UUID node id with 400', async () => {
    const req = createMockRequest('GET', `http://localhost/api/v1/nodes/not-a-uuid/disk-full-eta`);
    const res = await GET(req, makeParams('not-a-uuid'));
    expect(res.status).toBe(400);
  });

  it('returns 404 when the node does not exist', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }); // node lookup
    const req = createMockRequest('GET', `http://localhost/api/v1/nodes/${NODE_ID}/disk-full-eta`);
    const res = await GET(req, makeParams(NODE_ID));
    expect(res.status).toBe(404);
  });

  it('returns a watch verdict for a node with steadily rising disk usage', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: NODE_ID, name: 'test-node' }] }) // node lookup
      .mockResolvedValueOnce({ rows: risingMetricRows(50, 56, 6) });         // node metrics (raw tier)

    const req = createMockRequest('GET', `http://localhost/api/v1/nodes/${NODE_ID}/disk-full-eta`);
    const res = await GET(req, makeParams(NODE_ID));
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.nodeId).toBe(NODE_ID);
    expect(body.data.level).toBe('watch');
    expect(body.data.etaHours).not.toBeNull();
    expect(body.data.reasonCodes).toContain('disk_usage_rising');
  });

  it('returns none with a null ETA for flat disk usage', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: NODE_ID, name: 'test-node' }] })
      .mockResolvedValueOnce({ rows: risingMetricRows(70, 70, 6) }); // flat

    const req = createMockRequest('GET', `http://localhost/api/v1/nodes/${NODE_ID}/disk-full-eta`);
    const res = await GET(req, makeParams(NODE_ID));
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.data.level).toBe('none');
    expect(body.data.etaHours).toBeNull();
    expect(body.data.reasonCodes).toContain('disk_usage_flat');
  });

  it('handles a node already at 100% disk usage', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: NODE_ID, name: 'test-node' }] })
      .mockResolvedValueOnce({ rows: risingMetricRows(100, 100, 6) });

    const req = createMockRequest('GET', `http://localhost/api/v1/nodes/${NODE_ID}/disk-full-eta`);
    const res = await GET(req, makeParams(NODE_ID));
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.data.level).toBe('predicted');
    expect(body.data.etaHours).toBe(0);
    expect(body.data.reasonCodes).toContain('disk_full_now');
  });

  it('clamps an out-of-range windowHours query param', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: NODE_ID, name: 'test-node' }] })
      .mockResolvedValueOnce({ rows: risingMetricRows(50, 55, 6) });

    const req = createMockRequest(
      'GET',
      `http://localhost/api/v1/nodes/${NODE_ID}/disk-full-eta?windowHours=99999`
    );
    const res = await GET(req, makeParams(NODE_ID));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.windowHours).toBe(168); // MAX_WINDOW_HOURS
  });

  it('returns insufficient_data for a node with too few samples', async () => {
    const now = Date.now();
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: NODE_ID, name: 'test-node' }] })
      .mockResolvedValueOnce({
        rows: [
          { disk_percent: 50, collected_at: new Date(now - 2 * MIN).toISOString() },
          { disk_percent: 51, collected_at: new Date(now).toISOString() },
        ],
      });

    const req = createMockRequest('GET', `http://localhost/api/v1/nodes/${NODE_ID}/disk-full-eta`);
    const res = await GET(req, makeParams(NODE_ID));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.level).toBe('none');
    expect(body.data.etaHours).toBeNull();
    expect(body.data.reasonCodes).toContain('insufficient_data');
  });
});
