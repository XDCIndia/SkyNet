/**
 * Tests for GET /api/v1/nodes/[id]/stall-risk (#478)
 *
 * DB is mocked via lib/test-utils; the metric rows form a synthetic decaying
 * time series so the forecaster should return a "predicted" verdict.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/nodes/[id]/stall-risk/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const NODE_ID = 'a1b2c3d4-0000-0000-0000-000000000042';
const MIN = 60_000;

function makeParams(id: string) {
  return { params: Promise.resolve({ id }) } as any;
}

/** Decaying block-advance rate 4/min → ~0 over 2h, 30s cadence. */
function decayingMetricRows() {
  const now = Date.now();
  const start = now - 120 * MIN;
  const rows = [];
  let heightExact = 1_000_000;
  for (let t = start; t <= now; t += 30_000) {
    const f = (t - start) / (120 * MIN);
    heightExact += Math.max(0, 4 * (1 - f)) * 0.5;
    rows.push({
      block_height: String(Math.round(heightExact)),
      peer_count: 12,
      collected_at: new Date(t).toISOString(),
    });
  }
  return rows;
}

describe('GET /api/v1/nodes/[id]/stall-risk', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // flush any unconsumed mockResolvedValueOnce/mockRejectedValueOnce
    // queued by a previous test — clearAllMocks only resets call history
    mockQuery.mockReset();
  });

  it('rejects a non-UUID node id with 400', async () => {
    const req = createMockRequest('GET', `http://localhost/api/v1/nodes/not-a-uuid/stall-risk`);
    const res = await GET(req, makeParams('not-a-uuid'));
    expect(res.status).toBe(400);
  });

  it('returns 404 when the node does not exist', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }); // node lookup
    const req = createMockRequest('GET', `http://localhost/api/v1/nodes/${NODE_ID}/stall-risk`);
    const res = await GET(req, makeParams(NODE_ID));
    expect(res.status).toBe(404);
  });

  it('returns a predicted verdict for a decaying node while the fleet advances', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: NODE_ID, name: 'test-node' }] }) // node lookup
      .mockResolvedValueOnce({ rows: decayingMetricRows() })                  // node metrics
      .mockResolvedValueOnce({ rows: [{ node_id: 'peer-1', rate: '4' }, { node_id: 'peer-2', rate: '3.8' }] }) // fleet
      .mockRejectedValueOnce(new Error('relation "skynet.stall_predictions" does not exist')) // open predictions
      .mockRejectedValueOnce(new Error('relation "skynet.stall_predictions" does not exist')); // accuracy

    const req = createMockRequest('GET', `http://localhost/api/v1/nodes/${NODE_ID}/stall-risk`);
    const res = await GET(req, makeParams(NODE_ID));
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.nodeId).toBe(NODE_ID);
    expect(body.data.level).toBe('predicted');
    expect(body.data.etaMinutes).toBeLessThanOrEqual(120);
    expect(body.data.reasonCodes).toContain('block_rate_decay');
    expect(body.data.peersAdvancing).toBe(true);
    expect(body.data.fleetMedianRatePerMin).toBeCloseTo(3.9, 1);
    // graceful degradation when migration 104 is not applied
    expect(body.data.openPredictions).toEqual([]);
    expect(body.data.accuracy).toBeNull();
  });

  it('returns none for a steadily advancing node', async () => {
    const now = Date.now();
    const rows = [];
    for (let t = now - 120 * MIN; t <= now; t += 30_000) {
      rows.push({
        block_height: String(Math.round(1_000_000 + (t - (now - 120 * MIN)) / MIN * 4)),
        peer_count: 12,
        collected_at: new Date(t).toISOString(),
      });
    }
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: NODE_ID, name: 'test-node' }] })
      .mockResolvedValueOnce({ rows })
      .mockResolvedValueOnce({ rows: [{ node_id: 'peer-1', rate: '4' }] })
      .mockResolvedValueOnce({ rows: [] })  // open predictions
      .mockResolvedValueOnce({ rows: [{ total: '4', stalls: '3' }] }); // accuracy

    const req = createMockRequest('GET', `http://localhost/api/v1/nodes/${NODE_ID}/stall-risk`);
    const res = await GET(req, makeParams(NODE_ID));
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.data.level).toBe('none');
    expect(body.data.accuracy).toEqual({ total: 4, stalls: 3, hitRate: 0.75 });
  });
});
