/**
 * #883 — GET /api/v1/peers/matrix read skynet.peer_snapshots (populated
 * exclusively by the Go agent's admin_peers probe, ~3 of 851 fleet nodes
 * today). With 0 rows fleet-wide, every fleet node's `peerCount: 0` read as
 * a genuine "this node has no peers" measurement, indistinguishable from
 * "this node isn't agent-monitored" — a downstream average
 * (avgPeersPerNode in app/peers/page.tsx) would compute a fabricated-looking
 * "0.0 peers/node" over data that was never collected.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { GET } from '@/app/api/v1/peers/matrix/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

function mockMatrixQueries(
  overrides: Partial<{ hasEverRecorded: boolean; nodes: object[]; peers: object[] }> = {}
) {
  const { hasEverRecorded = false, nodes = [{ id: 'node-1', name: 'alpha' }], peers = [] } = overrides;
  mockQuery
    .mockResolvedValueOnce({ rows: [{ has_ever_recorded: hasEverRecorded }] }) // everRecordedResult
    .mockResolvedValueOnce({ rows: nodes }) // nodesResult
    .mockResolvedValueOnce({ rows: peers }); // peersResult
}

describe('GET /api/v1/peers/matrix — measured/unmeasured contract (#883)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('reports measured: false with a reason naming agent coverage when peer_snapshots has never been written', async () => {
    mockMatrixQueries({ hasEverRecorded: false });
    const req = createMockRequest('GET', '/api/v1/peers/matrix');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.measured).toBe(false);
    expect(body.unmeasuredReason).toMatch(/agent-monitored/);
    expect(body.unmeasuredReason).toMatch(/peer_snapshots/);
    // Every node still gets peerCount: 0 — that value is not removed, only
    // disclosed as unmeasured, so nothing downstream silently blanks.
    expect(body.nodes[0].peerCount).toBe(0);
  });

  it('reports measured: true (no unmeasuredReason) once peer_snapshots has ever recorded a row', async () => {
    mockMatrixQueries({ hasEverRecorded: true });
    const req = createMockRequest('GET', '/api/v1/peers/matrix');
    const res = await GET(req);
    const body = await res.json();

    expect(body.measured).toBe(true);
    expect(body.unmeasuredReason).toBeUndefined();
  });

  it('queries all-time existence with no time window (EXISTS, not a windowed COUNT)', async () => {
    mockMatrixQueries();
    const req = createMockRequest('GET', '/api/v1/peers/matrix');
    await GET(req);
    const everRecordedCall = mockQuery.mock.calls[0] as [string, unknown[] | undefined];
    expect(everRecordedCall[0]).toMatch(/EXISTS\s*\(\s*SELECT 1 FROM skynet\.peer_snapshots\s*\)/i);
    expect(everRecordedCall[0]).not.toMatch(/INTERVAL/i);
  });
});
