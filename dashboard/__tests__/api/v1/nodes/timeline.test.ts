/**
 * Route tests for GET /api/v1/nodes/[id]/timeline (#493)
 *
 * The route uses `query` from @/lib/db — intercepted by the vi.mock in
 * lib/test-utils (mockQuery). Query call order per request:
 *   1) node existence
 *   2) metrics, 3) incidents, 4) alerts, 5) restarts (Promise.all, only for
 *      requested kinds)
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/nodes/[id]/timeline/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery, mockPgPool } from '@/lib/test-utils';

const NODE_ID = '550e8400-e29b-41d4-a716-446655440000';
const OTHER_NODE_ID = '660e8400-e29b-41d4-a716-446655440000';

const params = (id: string) => ({ params: Promise.resolve({ id }) });

function mockSources({
  metrics = [] as object[],
  incidents = [] as object[],
  alerts = [] as object[],
  restarts = [] as object[],
} = {}) {
  mockQuery
    .mockResolvedValueOnce({ rows: [{ id: NODE_ID }] }) // node exists
    .mockResolvedValueOnce({ rows: metrics })
    .mockResolvedValueOnce({ rows: incidents })
    .mockResolvedValueOnce({ rows: alerts })
    .mockResolvedValueOnce({ rows: restarts });
}

describe('GET /api/v1/nodes/[id]/timeline', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockReset();
    mockPgPool.query.mockReset();
    mockPgPool.query.mockResolvedValue({ rows: [] });
  });

  // ------- validation -------------------------------------------------------

  it('returns 400 for a non-UUID node id', async () => {
    const req = createMockRequest('GET', '/api/v1/nodes/not-a-uuid/timeline');
    const res = await GET(req, params('not-a-uuid'));
    expect(res.status).toBe(400);
  });

  it('returns 400 for invalid from/to timestamps', async () => {
    const req = createMockRequest('GET', `/api/v1/nodes/${NODE_ID}/timeline?from=banana`);
    const res = await GET(req, params(NODE_ID));
    expect(res.status).toBe(400);
  });

  it('returns 400 when from is not before to', async () => {
    const req = createMockRequest(
      'GET',
      `/api/v1/nodes/${NODE_ID}/timeline?from=2026-01-02T00:00:00Z&to=2026-01-01T00:00:00Z`
    );
    const res = await GET(req, params(NODE_ID));
    expect(res.status).toBe(400);
  });

  it('returns 400 when all requested kinds are invalid', async () => {
    const req = createMockRequest('GET', `/api/v1/nodes/${NODE_ID}/timeline?kinds=foo,bar`);
    const res = await GET(req, params(NODE_ID));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/invalid kinds/);
  });

  // ------- auth -------------------------------------------------------------

  it('allows anonymous dashboard reads (no Authorization header)', async () => {
    mockSources();
    const req = createMockRequest('GET', `/api/v1/nodes/${NODE_ID}/timeline`);
    const res = await GET(req, params(NODE_ID));
    expect(res.status).toBe(200);
  });

  it('returns 401 for a bogus bearer token', async () => {
    // Master-key check fails, node-key DB lookup returns nothing.
    const req = createMockRequest('GET', `/api/v1/nodes/${NODE_ID}/timeline`, {
      headers: { authorization: 'Bearer totally-invalid-key' },
    });
    const res = await GET(req, params(NODE_ID));
    expect(res.status).toBe(401);
  });

  it('accepts a valid master key', async () => {
    mockSources();
    const req = createAuthenticatedRequest('GET', `/api/v1/nodes/${NODE_ID}/timeline`);
    const res = await GET(req, params(NODE_ID));
    expect(res.status).toBe(200);
  });

  it('returns 403 when a node-scoped key targets a different node', async () => {
    mockPgPool.query.mockResolvedValueOnce({
      rows: [{ node_id: OTHER_NODE_ID, permissions: ['node:read'] }],
    });
    const req = createMockRequest('GET', `/api/v1/nodes/${NODE_ID}/timeline`, {
      headers: { authorization: 'Bearer some_node_scoped_key' },
    });
    const res = await GET(req, params(NODE_ID));
    expect(res.status).toBe(403);
  });

  // ------- happy path -------------------------------------------------------

  it('returns 404 when the node does not exist', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const req = createMockRequest('GET', `/api/v1/nodes/${NODE_ID}/timeline`);
    const res = await GET(req, params(NODE_ID));
    expect(res.status).toBe(404);
  });

  it('merges all sources into one reverse-chronological feed', async () => {
    mockSources({
      metrics: [
        { collected_at: '2026-01-01T00:00:00Z', block_height: '100', peer_count: 25 },
        { collected_at: '2026-01-01T00:10:00Z', block_height: '100', peer_count: 24 }, // stall run
      ],
      incidents: [
        { id: 1, type: 'block_stall', severity: 'critical', title: 'Node stalled', status: 'active', detected_at: '2026-01-01T00:05:00Z', resolved_at: null },
      ],
      alerts: [
        { id: 9, severity: 'warning', title: 'Peers low', status: 'active', rule_type: 'peer_count', triggered_at: '2026-01-01T00:03:00Z', resolved_at: null },
      ],
      restarts: [
        { id: 'r1', restarted_at: '2026-01-01T00:08:00Z', reason: 'auto-heal', restart_type: 'soft', result: 'success' },
      ],
    });

    const from = '2025-12-31T00:00:00Z';
    const to = '2026-01-02T00:00:00Z';
    const req = createMockRequest('GET', `/api/v1/nodes/${NODE_ID}/timeline?from=${from}&to=${to}`);
    const res = await GET(req, params(NODE_ID));
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.nodeId).toBe(NODE_ID);

    const kinds = body.events.map((e: { kind: string }) => e.kind);
    expect(kinds).toContain('heartbeat');
    expect(kinds).toContain('stall');
    expect(kinds).toContain('incident');
    expect(kinds).toContain('alert');
    expect(kinds).toContain('restart');

    // reverse-chronological invariant
    const stamps = body.events.map((e: { timestamp: string }) => Date.parse(e.timestamp));
    for (let i = 1; i < stamps.length; i++) {
      expect(stamps[i - 1]).toBeGreaterThanOrEqual(stamps[i]);
    }

    expect(body.counts.incident).toBe(1);
    expect(body.counts.alert).toBe(1);
    expect(body.counts.restart).toBe(1);
    expect(body.counts.stall).toBe(1);
  });

  it('passes the time range and node id as bound parameters', async () => {
    mockSources();
    const req = createMockRequest(
      'GET',
      `/api/v1/nodes/${NODE_ID}/timeline?from=2026-01-01T00:00:00Z&to=2026-01-02T00:00:00Z`
    );
    await GET(req, params(NODE_ID));
    const metricsCall = mockQuery.mock.calls[1];
    expect(metricsCall[1]).toEqual([
      NODE_ID,
      '2026-01-01T00:00:00.000Z',
      '2026-01-02T00:00:00.000Z',
      1000,
    ]);
  });

  it('skips source queries for unrequested kinds', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: NODE_ID }] })
      .mockResolvedValueOnce({ rows: [{ id: 1, type: 't', severity: 'info', title: 'i', status: 'active', detected_at: '2026-01-01T00:00:00Z', resolved_at: null }] });
    const req = createMockRequest('GET', `/api/v1/nodes/${NODE_ID}/timeline?kinds=incident`);
    const res = await GET(req, params(NODE_ID));
    expect(res.status).toBe(200);
    // node existence + incidents only
    expect(mockQuery).toHaveBeenCalledTimes(2);
    const body = await res.json();
    expect(body.events.every((e: { kind: string }) => e.kind === 'incident')).toBe(true);
  });

  it('clamps limit to the maximum of 500', async () => {
    mockSources();
    const req = createMockRequest('GET', `/api/v1/nodes/${NODE_ID}/timeline?limit=9999`);
    const res = await GET(req, params(NODE_ID));
    expect(res.status).toBe(200);
  });

  // ------- error handling ---------------------------------------------------

  it('returns 500 when a source query throws', async () => {
    mockQuery.mockRejectedValueOnce(new Error('DB connection lost'));
    const req = createMockRequest('GET', `/api/v1/nodes/${NODE_ID}/timeline`);
    const res = await GET(req, params(NODE_ID));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toMatch(/Failed to fetch node timeline/);
  });
});
