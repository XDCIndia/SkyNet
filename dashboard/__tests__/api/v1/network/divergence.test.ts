import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/network/divergence/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

// Epic #474 — fleet-wide multi-client divergence watchdog (visibility layer).

const CHAIN_ROWS_AGREE = [
  { node_id: 'n1', node_name: 'geth-1', client_type: 'geth', block_height: '100', block_hash: '0xaaaa000000000000000000000000000000000000000000000000000000000001' },
  { node_id: 'n2', node_name: 'reth-1', client_type: 'reth', block_height: '100', block_hash: '0xaaaa000000000000000000000000000000000000000000000000000000000001' },
];

const CHAIN_ROWS_DIVERGED = [
  { node_id: 'n1', node_name: 'geth-1', client_type: 'geth', block_height: '100', block_hash: '0xaaaa000000000000000000000000000000000000000000000000000000000001' },
  { node_id: 'n2', node_name: 'reth-1', client_type: 'reth', block_height: '100', block_hash: '0xbbbb000000000000000000000000000000000000000000000000000000000002' },
];

const ACTIVE_EVENT_ROW = {
  id: '7',
  block_height: '100',
  node_a_id: 'n1',
  node_a_hash: '0xaaaa000000000000000000000000000000000000000000000000000000000001',
  node_b_id: 'n2',
  node_b_hash: '0xbbbb000000000000000000000000000000000000000000000000000000000002',
  detected_at: '2026-07-26T04:00:00.000Z',
  resolved_at: null,
  node_a_name: 'geth-1',
  node_a_client_type: 'geth',
  node_b_name: 'reth-1',
  node_b_client_type: 'reth',
};

const RESOLVED_EVENT_ROW = {
  ...ACTIVE_EVENT_ROW,
  id: '3',
  block_height: '90',
  detected_at: '2026-07-26T01:00:00.000Z',
  resolved_at: '2026-07-26T01:05:00.000Z',
};

function mockQueries({ chains = [], active = [], recent = [], heads = [] }: { chains?: any[]; active?: any[]; recent?: any[]; heads?: any[] }) {
  mockQuery
    .mockResolvedValueOnce(chains)   // chain comparison
    .mockResolvedValueOnce(active)   // active events
    .mockResolvedValueOnce(recent)   // recent events
    .mockResolvedValueOnce(heads);   // per-(node, client) heads (migration 155)
}

const CLIENT_HEAD_ROWS = [
  { node_id: 'n1', node_name: 'dual-1', client_type: 'geth', client_version: 'v2.4.0', block_height: '100', block_hash: '0xaaaa000000000000000000000000000000000000000000000000000000000001', is_syncing: false, reported_at: '2026-07-26T04:00:00.000Z' },
  { node_id: 'n1', node_name: 'dual-1', client_type: 'reth', client_version: 'v1.1.0', block_height: '100', block_hash: '0xaaaa000000000000000000000000000000000000000000000000000000000001', is_syncing: false, reported_at: '2026-07-26T04:00:00.000Z' },
];

const CLIENT_HEAD_ROWS_DIVERGED = [
  CLIENT_HEAD_ROWS[0],
  { ...CLIENT_HEAD_ROWS[1], block_hash: '0xbbbb000000000000000000000000000000000000000000000000000000000002' },
];

describe('/api/v1/network/divergence (#474)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects an invalid window with 400', async () => {
    const res = await GET(createMockRequest('GET', '/api/v1/network/divergence?window=3d'));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('INVALID_WINDOW');
  });

  it('returns 401 when an Authorization header is present but invalid', async () => {
    const res = await GET(
      createMockRequest('GET', '/api/v1/network/divergence', {
        headers: { Authorization: 'Bearer wrong_key' },
      })
    );
    expect(res.status).toBe(401);
  });

  it('reports in_sync when chains agree and no events are active', async () => {
    mockQueries({ chains: CHAIN_ROWS_AGREE, active: [], recent: [] });

    const res = await GET(createMockRequest('GET', '/api/v1/network/divergence'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.available).toBe(true);
    expect(body.data.status).toBe('in_sync');
    expect(body.data.chains).toHaveLength(2);
    expect(body.data.chains.map((c: any) => c.clientType).sort()).toEqual(['geth', 'reth']);
    expect(body.data.chains[0].headHashPrefix).toHaveLength(12);
    expect(body.data.events).toEqual([]);
    expect(body.data.pairSummary).toEqual([]);
    expect(body.data.summary).toEqual({ chainsCompared: 2, activeEvents: 0, recentEvents: 0 });
  });

  it('reports diverged from live heads even without stored events', async () => {
    mockQueries({ chains: CHAIN_ROWS_DIVERGED, active: [], recent: [] });

    const res = await GET(createMockRequest('GET', '/api/v1/network/divergence'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.status).toBe('diverged');
    expect(body.data.summary.activeEvents).toBe(0);
  });

  it('reports diverged when unresolved events exist and aggregates per client pair', async () => {
    mockQueries({
      chains: CHAIN_ROWS_AGREE,
      active: [ACTIVE_EVENT_ROW],
      recent: [ACTIVE_EVENT_ROW, RESOLVED_EVENT_ROW],
    });

    const res = await GET(createMockRequest('GET', '/api/v1/network/divergence'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.status).toBe('diverged');

    // pair aggregation: same unordered pair, active+recent counted separately
    expect(body.data.pairSummary).toHaveLength(1);
    expect(body.data.pairSummary[0]).toMatchObject({
      clientA: 'geth',
      clientB: 'reth',
      active: 1,
      recent: 2,
      lastDetectedAt: '2026-07-26T04:00:00.000Z',
    });

    // event history mapping, newest first
    expect(body.data.events).toHaveLength(2);
    const [active, resolved] = body.data.events;
    expect(active).toMatchObject({
      id: 7,
      blockHeight: 100,
      state: 'active',
      resolvedAt: null,
      nodeA: { id: 'n1', name: 'geth-1', clientType: 'geth', hashPrefix: '0xaaaa000000' },
      nodeB: { id: 'n2', name: 'reth-1', clientType: 'reth', hashPrefix: '0xbbbb000000' },
    });
    expect(resolved.state).toBe('resolved');
    expect(resolved.resolvedAt).toBe('2026-07-26T01:05:00.000Z');

    expect(body.data.summary).toEqual({ chainsCompared: 2, activeEvents: 1, recentEvents: 2 });
  });

  it('degrades to available:false when the events table is missing', async () => {
    mockQuery
      .mockResolvedValueOnce(CHAIN_ROWS_AGREE)
      .mockRejectedValueOnce(Object.assign(new Error('relation "skynet.block_divergence_events" does not exist'), { code: '42P01' }))
      .mockResolvedValueOnce([]); // client heads

    const res = await GET(createMockRequest('GET', '/api/v1/network/divergence'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.available).toBe(false);
    expect(body.data.events).toEqual([]);
    expect(body.data.pairSummary).toEqual([]);
    // live chain comparison still works
    expect(body.data.chains).toHaveLength(2);
    expect(body.data.status).toBe('in_sync');
  });

  it('returns per-node client heads with in-sync flags (migration 155)', async () => {
    mockQueries({ chains: CHAIN_ROWS_AGREE, active: [], recent: [], heads: CLIENT_HEAD_ROWS });

    const res = await GET(createMockRequest('GET', '/api/v1/network/divergence'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.clientHeads.available).toBe(true);
    expect(body.data.clientHeads.nodes).toHaveLength(1);
    const node = body.data.clientHeads.nodes[0];
    expect(node.nodeName).toBe('dual-1');
    expect(node.clients.map((c: any) => c.clientType)).toEqual(['geth', 'reth']);
    expect(node.clients[0].hashPrefix).toHaveLength(12);
    expect(node.inSync).toBe(true);
    expect(body.data.status).toBe('in_sync');
  });

  it('reports diverged when a multi-client node disagrees with itself', async () => {
    mockQueries({ chains: CHAIN_ROWS_AGREE, active: [], recent: [], heads: CLIENT_HEAD_ROWS_DIVERGED });

    const res = await GET(createMockRequest('GET', '/api/v1/network/divergence'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.clientHeads.nodes[0].inSync).toBe(false);
    expect(body.data.status).toBe('diverged');
  });

  it('degrades clientHeads when the heads table is missing', async () => {
    mockQuery
      .mockResolvedValueOnce(CHAIN_ROWS_AGREE)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(Object.assign(new Error('relation "skynet.node_client_heads" does not exist'), { code: '42P01' }));

    const res = await GET(createMockRequest('GET', '/api/v1/network/divergence'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.available).toBe(true);
    expect(body.data.clientHeads).toEqual({ available: false, nodes: [] });
    expect(body.data.status).toBe('in_sync');
  });

  it('returns 500 on unexpected database errors', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection reset'));

    const res = await GET(createMockRequest('GET', '/api/v1/network/divergence'));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.code).toBe('INTERNAL_ERROR');
  });
});
