import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/nodes/[id]/divergence/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

// Epic #474 — per-node divergence history.

const NODE_ID = '550e8400-e29b-41d4-a716-446655440000';
const NODE_ROW = { id: NODE_ID, name: 'dual-1', client_type: 'geth' };

const HEAD_ROWS = [
  { client_type: 'geth', client_version: 'v2.4.0', block_height: '100', block_hash: '0xaaaa000000000000000000000000000000000000000000000000000000000001', is_syncing: false, reported_at: '2026-07-26T04:00:00.000Z' },
  { client_type: 'reth', client_version: 'v1.1.0', block_height: '100', block_hash: '0xaaaa000000000000000000000000000000000000000000000000000000000001', is_syncing: false, reported_at: '2026-07-26T04:00:00.000Z' },
];

const EVENT_ROW = {
  id: '7',
  block_height: '100',
  node_a_id: NODE_ID,
  node_a_hash: '0xaaaa000000000000000000000000000000000000000000000000000000000001',
  node_b_id: 'n2',
  node_b_hash: '0xbbbb000000000000000000000000000000000000000000000000000000000002',
  detected_at: '2026-07-26T04:00:00.000Z',
  resolved_at: null,
  node_a_name: 'dual-1',
  node_a_client_type: 'geth',
  node_b_name: 'other-1',
  node_b_client_type: 'reth',
};

function mockQueries({ node = NODE_ROW, heads = [], events = [] }: { node?: any; heads?: any[]; events?: any[] }) {
  mockQuery
    .mockResolvedValueOnce(node)    // node lookup (queryOne)
    .mockResolvedValueOnce(heads)   // node_client_heads rows
    .mockResolvedValueOnce(events); // block_divergence_events rows
}

function getFor(id: string = NODE_ID, query = '') {
  return GET(
    createMockRequest('GET', `/api/v1/nodes/${id}/divergence${query}`),
    { params: Promise.resolve({ id }) }
  );
}

describe('/api/v1/nodes/[id]/divergence (#474)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // clearAllMocks does not flush queued mockResolvedValueOnce values —
    // tests that return early (404/401) would leak them into the next test.
    mockQuery.mockReset();
  });

  it('returns 404 for an unknown node', async () => {
    mockQueries({ node: null });

    const res = await getFor();
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.code).toBe('NODE_NOT_FOUND');
  });

  it('returns 401 when an Authorization header is present but invalid', async () => {
    const res = await GET(
      createMockRequest('GET', `/api/v1/nodes/${NODE_ID}/divergence`, {
        headers: { Authorization: 'Bearer wrong_key' },
      }),
      { params: Promise.resolve({ id: NODE_ID }) }
    );
    expect(res.status).toBe(401);
  });

  it('returns client heads and divergence events for the node', async () => {
    mockQueries({ heads: HEAD_ROWS, events: [EVENT_ROW] });

    const res = await getFor();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.nodeId).toBe(NODE_ID);
    expect(body.data.nodeName).toBe('dual-1');

    expect(body.data.clientHeads.available).toBe(true);
    expect(body.data.clientHeads.inSync).toBe(true);
    expect(body.data.clientHeads.clients).toHaveLength(2);
    expect(body.data.clientHeads.clients[0]).toMatchObject({
      clientType: 'geth',
      clientVersion: 'v2.4.0',
      blockHeight: 100,
      hashPrefix: '0xaaaa000000',
      isSyncing: false,
    });

    expect(body.data.events.available).toBe(true);
    expect(body.data.events.activeCount).toBe(1);
    expect(body.data.events.items).toHaveLength(1);
    expect(body.data.events.items[0]).toMatchObject({
      id: 7,
      blockHeight: 100,
      state: 'active',
      nodeA: { id: NODE_ID, name: 'dual-1', clientType: 'geth', hashPrefix: '0xaaaa000000' },
      nodeB: { id: 'n2', name: 'other-1', clientType: 'reth', hashPrefix: '0xbbbb000000' },
    });
  });

  it('flags inSync=false when the node\'s clients disagree at a shared height', async () => {
    const diverged = [
      HEAD_ROWS[0],
      { ...HEAD_ROWS[1], block_hash: '0xbbbb000000000000000000000000000000000000000000000000000000000002' },
    ];
    mockQueries({ heads: diverged, events: [] });

    const res = await getFor();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.clientHeads.inSync).toBe(false);
  });

  it('reports inSync=null for single-client nodes', async () => {
    mockQueries({ heads: [HEAD_ROWS[0]], events: [] });

    const res = await getFor();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.clientHeads.inSync).toBeNull();
  });

  it('degrades per section when the backing tables are missing', async () => {
    mockQuery
      .mockResolvedValueOnce(NODE_ROW)
      .mockRejectedValueOnce(Object.assign(new Error('relation "skynet.node_client_heads" does not exist'), { code: '42P01' }))
      .mockRejectedValueOnce(Object.assign(new Error('relation "skynet.block_divergence_events" does not exist'), { code: '42P01' }));

    const res = await getFor();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.clientHeads).toMatchObject({ available: false, inSync: null, clients: [] });
    expect(body.data.events).toMatchObject({ available: false, activeCount: 0, items: [] });
  });

  it('clamps an out-of-range limit instead of failing', async () => {
    mockQueries({ heads: [], events: [] });

    const res = await getFor(NODE_ID, '?limit=9999');
    expect(res.status).toBe(200);
  });

  it('returns 500 on unexpected database errors', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection reset'));

    const res = await getFor();
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.code).toBe('INTERNAL_ERROR');
  });
});
