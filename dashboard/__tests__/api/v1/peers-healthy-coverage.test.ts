/**
 * #883 — GET /api/v1/peers/healthy sources `allPeers`/`healthyPeers` from
 * two places: skynet.peer_snapshots (Go agent's admin_peers probe, ~3 of
 * 851 fleet nodes today — see #890) and each node's self-reported `enode`
 * on skynet.nodes (populated by every heartbeat, not agent-gated). Only
 * the first source is a coverage gap; `coverage.peerSnapshotsMeasured`
 * discloses it without zeroing out the legitimately-sourced counts.
 *
 * Isolated into its own file (fresh module registry) so the route's
 * module-level 5-minute response cache — shared across tests within one
 * file — doesn't mask whether the EXISTS query actually ran.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { GET } from '@/app/api/v1/peers/healthy/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

describe('GET /api/v1/peers/healthy — peer_snapshots coverage disclosure (#883)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('reports coverage.peerSnapshotsMeasured: false with a reason when peer_snapshots has never been written', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ has_ever_recorded: false }] }) // everRecordedResult
      .mockResolvedValueOnce({ rows: [] }) // peer_snapshots (empty)
      .mockResolvedValueOnce({ rows: [] }); // registered node enodes (also none, for a clean check)

    const req = createMockRequest('GET', '/api/v1/peers/healthy');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.coverage.peerSnapshotsMeasured).toBe(false);
    expect(body.coverage.unmeasuredReason).toMatch(/agent-monitored/);
    expect(body.coverage.unmeasuredReason).toMatch(/peer_snapshots/);
  });

  it('queries all-time existence with no time window (EXISTS, not a windowed COUNT)', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ has_ever_recorded: false }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });

    const req = createMockRequest('GET', '/api/v1/peers/healthy?format=text');
    await GET(req);
    const everRecordedCall = mockQuery.mock.calls[0] as [string, unknown[] | undefined];
    expect(everRecordedCall[0]).toMatch(/EXISTS\s*\(\s*SELECT 1 FROM skynet\.peer_snapshots\s*\)/i);
    expect(everRecordedCall[0]).not.toMatch(/INTERVAL/i);
  });
});
