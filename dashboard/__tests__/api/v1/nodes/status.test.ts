/**
 * Regression tests for GET /api/v1/nodes/[id]/status (#826).
 *
 * Before this fix, network height (and therefore sync%) was resolved from a
 * hardcoded `mainnet`/`apothem` RPC map keyed off the node's `network` name
 * string, with an all-chain (not per-chain) fleet-max fallback. A node on
 * any other chain silently got mainnet's RPC height, or the whole fleet's
 * max block regardless of chain — both wrong. The fix keys everything off
 * the numeric chain_id via lib/rpc.ts's registry-driven rpcUrlForChain(),
 * with a per-chain (not fleet-wide) fallback query.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/nodes/[id]/status/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const NODE_ID = 'a1b2c3d4-0000-0000-0000-000000000042';
const params = (id: string) => ({ params: Promise.resolve({ id }) });

function mockStatusQueries({
  node,
  metrics = [] as object[],
  incidents = [] as object[],
  peers = [] as object[],
  commands = [] as object[],
  rateSamples = [] as object[],
  networkHeightFallback,
}: {
  node: object | null;
  metrics?: object[];
  incidents?: object[];
  peers?: object[];
  commands?: object[];
  rateSamples?: object[];
  networkHeightFallback?: number;
}) {
  mockQuery
    .mockResolvedValueOnce({ rows: node ? [node] : [] }) // node lookup
    .mockResolvedValueOnce({ rows: metrics }) // latest metrics
    .mockResolvedValueOnce({ rows: incidents }) // incidents
    .mockResolvedValueOnce({ rows: peers }) // active peers
    .mockResolvedValueOnce({ rows: commands }) // pending commands
    .mockResolvedValueOnce({ rows: rateSamples }) // rate samples
    // #835: getCurrentEpoch() (lib/consensus-epoch.ts) runs next, via
    // queryOne — the same mockQuery queue. It's only skipped when the
    // metrics row already carries a non-null consensus_epoch, which none of
    // these fixtures do, so it always fires here. Resolves to undefined (no
    // masternode_snapshots row) — this suite is about network-height
    // resolution, not epoch fallback.
    .mockResolvedValueOnce(undefined);
  if (networkHeightFallback !== undefined) {
    mockQuery.mockResolvedValueOnce({ rows: [{ network_height: String(networkHeightFallback) }] });
  }
}

describe('GET /api/v1/nodes/[id]/status — per-chain network height (#826)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockReset();
    // RPC probes always fail in tests — every scenario below exercises the
    // per-chain fleet-max fallback path.
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network disabled in test')));
  });

  it('a node on an unregistered/novel chain id gets ITS chain fleet-max height, never the whole-fleet max', async () => {
    mockStatusQueries({
      node: { id: NODE_ID, name: 'novel-node', network: null, chain_id: 999999999 },
      metrics: [{ block_height: '42', chain_id: 999999999 }],
      networkHeightFallback: 42, // this chain's own max — not some other chain's huge height
    });

    const req = createMockRequest('GET', `http://localhost/api/v1/nodes/${NODE_ID}/status`);
    const res = await GET(req, params(NODE_ID));
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.status.networkHeight).toBe(42);
    expect(body.status.syncPercent).toBe(100); // fully synced against its OWN chain

    // The fleet-max fallback query must be scoped to this chain id.
    const fallbackCall = mockQuery.mock.calls[mockQuery.mock.calls.length - 1];
    expect(fallbackCall[0]).toMatch(/chain_id\s*=\s*\$1/);
    expect(fallbackCall[1]).toEqual([999999999]);
  });

  it('a favourite-but-unbranded chain (34093) still resolves height correctly, not via a mainnet default', async () => {
    mockStatusQueries({
      node: { id: NODE_ID, name: 'featured-node', network: null, chain_id: 34093 },
      metrics: [{ block_height: '100', chain_id: 34093 }],
      networkHeightFallback: 100,
    });

    const req = createMockRequest('GET', `http://localhost/api/v1/nodes/${NODE_ID}/status`);
    const res = await GET(req, params(NODE_ID));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status.networkHeight).toBe(100);
    expect(body.status.syncPercent).toBe(100);
  });

  it('still returns 404 for a node id that does not exist', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const req = createMockRequest('GET', `http://localhost/api/v1/nodes/${NODE_ID}/status`);
    const res = await GET(req, params(NODE_ID));
    expect(res.status).toBe(404);
  });

  it('rejects a non-UUID id with 400', async () => {
    const req = createMockRequest('GET', 'http://localhost/api/v1/nodes/not-a-uuid/status');
    const res = await GET(req, params('not-a-uuid'));
    expect(res.status).toBe(400);
  });
});
