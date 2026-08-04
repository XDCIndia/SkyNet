/**
 * #883 — GET /api/v1/nodes/:id/peers reads skynet.peer_snapshots, populated
 * exclusively by the Go agent's admin_peers probe (~3 of 851 fleet nodes
 * today; see #890). For a node that has never been agent-monitored, an
 * empty `peers` array used to be indistinguishable from a genuine
 * zero-peer measurement. `diversity` (peer_geth/peer_erigon/... on
 * skynet.nodes) is a separate, broadly-populated source (every heartbeat
 * writes it) and is untouched by this fix.
 *
 * Statements reached via queryWithResilience() bypass the @/lib/db mock and
 * land on mockPgClient (see __tests__/api/v1/nodes/id-heartbeat.test.ts's
 * module doc for why).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { GET } from '@/app/api/v1/nodes/[id]/peers/route';
import { mockPgClient } from '@/lib/test-utils';

const NODE_ID = '550e8400-e29b-41d4-a716-446655440000';

function paramsFor(id: string) {
  return { params: Promise.resolve({ id }) };
}

function req(nodeId: string) {
  return new Request(`http://localhost/api/v1/nodes/${nodeId}/peers`) as any;
}

describe('GET /api/v1/nodes/:id/peers — measured/unmeasured contract (#883)', () => {
  beforeEach(() => {
    mockPgClient.query.mockReset();
  });

  it('reports measured: false with a reason naming agent coverage when this node has never reported into peer_snapshots', async () => {
    mockPgClient.query
      .mockResolvedValueOnce({ rows: [{ geth: 0, erigon: 0, nethermind: 0, reth: 0, unknown: 0 }] }) // diversityResult
      .mockResolvedValueOnce({ rows: [] }) // peersResult (empty)
      .mockResolvedValueOnce({ rows: [{ has_ever_recorded: false }] }); // #883 everRecordedResult (node-scoped)

    const res = await GET(req(NODE_ID), paramsFor(NODE_ID));
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.measured).toBe(false);
    expect(body.unmeasuredReason).toMatch(/agent-monitored/);
    expect(body.unmeasuredReason).toMatch(/peer_snapshots/);
    expect(body.peers).toEqual([]);
  });

  it('reports measured: true (no unmeasuredReason) once this node has ever recorded a row, even with an empty current window', async () => {
    mockPgClient.query
      .mockResolvedValueOnce({ rows: [{ geth: 0, erigon: 0, nethermind: 0, reth: 0, unknown: 0 }] }) // diversityResult
      .mockResolvedValueOnce({ rows: [] }) // peersResult (empty this window)
      .mockResolvedValueOnce({ rows: [{ has_ever_recorded: true }] }); // everRecordedResult

    const res = await GET(req(NODE_ID), paramsFor(NODE_ID));
    const body = await res.json();

    expect(body.measured).toBe(true);
    expect(body.unmeasuredReason).toBeUndefined();
  });

  it('does not run the existence check when peers are already present in this window (measured is trivially true)', async () => {
    mockPgClient.query
      .mockResolvedValueOnce({ rows: [{ geth: 1, erigon: 0, nethermind: 0, reth: 0, unknown: 0 }] }) // diversityResult
      .mockResolvedValueOnce({
        rows: [
          {
            ip: '1.2.3.4',
            clientType: 'geth',
            clientVersion: 'XDC/v1',
            caps: ['eth/68'],
            direction: 'outbound',
            country: 'US',
            city: 'NYC',
            capturedAt: new Date().toISOString(),
          },
        ],
      }); // peersResult (non-empty)

    const res = await GET(req(NODE_ID), paramsFor(NODE_ID));
    const body = await res.json();

    expect(body.measured).toBe(true);
    expect(body.unmeasuredReason).toBeUndefined();
    expect(mockPgClient.query).toHaveBeenCalledTimes(2);
  });

  it('scopes the existence check to this node_id (not a fleet-wide check)', async () => {
    mockPgClient.query
      .mockResolvedValueOnce({ rows: [{ geth: 0, erigon: 0, nethermind: 0, reth: 0, unknown: 0 }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ has_ever_recorded: false }] });

    await GET(req(NODE_ID), paramsFor(NODE_ID));

    const everRecordedCall = mockPgClient.query.mock.calls[2] as [string, unknown[]];
    expect(everRecordedCall[0]).toMatch(/EXISTS\s*\(\s*SELECT 1 FROM skynet\.peer_snapshots WHERE node_id = \$1\s*\)/i);
    expect(everRecordedCall[1]).toEqual([NODE_ID]);
  });
});
