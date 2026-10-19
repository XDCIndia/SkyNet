import { describe, it, expect, beforeEach, vi } from 'vitest';
import { DELETE as deleteNode } from '@/app/api/v1/fleet/nodes/route';
import { POST as createNode } from '@/app/api/v1/fleet/nodes/route';
import { DELETE as deactivateNode } from '@/app/api/v1/nodes/[id]/route';
import { createMockRequest, mockPgPool, mockQuery } from '@/lib/test-utils';

// #546: destructive node operations must require the `admin` permission —
// node-scoped keys (heartbeats/metrics) must not delete or register nodes.

const NODE_KEY = 'xdc_node_scoped_key';

function asNodeKey() {
  // authenticateRequest → skynet.api_keys lookup, then last_used_at touch
  mockPgPool.query
    .mockResolvedValueOnce({
      rows: [{ node_id: 'node-1', permissions: ['heartbeat', 'metrics', 'notifications', 'errors'] }],
    })
    .mockResolvedValueOnce({ rows: [] });
}

describe('admin gate on destructive node ops (#546)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('DELETE /api/nodes?name= returns 403 for a node-scoped key', async () => {
    asNodeKey();
    const req = createMockRequest('DELETE', 'http://localhost/api/nodes?name=victim', {
      headers: { Authorization: `Bearer ${NODE_KEY}` },
    });
    const res = await deleteNode(req);
    expect(res.status).toBe(403);
  });

  it('DELETE /api/nodes returns 401 without a token', async () => {
    const req = createMockRequest('DELETE', 'http://localhost/api/nodes?name=victim');
    const res = await deleteNode(req);
    expect(res.status).toBe(401);
  });

  it('POST /api/nodes returns 403 for a node-scoped key', async () => {
    asNodeKey();
    const req = createMockRequest('POST', 'http://localhost/api/nodes', {
      headers: { Authorization: `Bearer ${NODE_KEY}` },
      body: { name: 'x', host: '1.2.3.4', role: 'fullnode' },
    });
    const res = await createNode(req);
    expect(res.status).toBe(403);
  });

  it('DELETE /api/v1/nodes/[id] returns 403 for a node-scoped key', async () => {
    asNodeKey();
    const req = createMockRequest('DELETE', 'http://localhost/api/v1/nodes/some-id', {
      headers: { Authorization: `Bearer ${NODE_KEY}` },
    });
    const res = await deactivateNode(req, {
      params: Promise.resolve({ id: 'some-id' }),
    });
    expect(res.status).toBe(403);
  });

  it('DELETE /api/v1/nodes/[id] passes the gate for a master key', async () => {
    // master key → ['*'] → hasPermission('admin') passes; node lookup then 404s
    mockQuery.mockResolvedValue({ rows: [], rowCount: 0 });
    const req = createMockRequest('DELETE', 'http://localhost/api/v1/nodes/missing', {
      headers: { Authorization: 'Bearer test_master_key_12345' },
    });
    const res = await deactivateNode(req, {
      params: Promise.resolve({ id: 'missing' }),
    });
    expect(res.status).toBe(404);
  });
});
