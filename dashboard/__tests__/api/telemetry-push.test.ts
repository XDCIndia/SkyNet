import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v2/telemetry/push/route';
import { createMockRequest, mockPgPool, mockQuery } from '@/lib/test-utils';

// #552: deterministic node-ownership check + honest 409 on unresolved nodes.

const NODE_KEY = 'xdc_node_scoped_key';
const MASTER_KEY = 'test_master_key_12345';

function asNodeKey(permissions = ['heartbeat', 'metrics']) {
  mockPgPool.query
    .mockResolvedValueOnce({ rows: [{ node_id: 'node-1', permissions }] })
    .mockResolvedValueOnce({ rows: [] });
}

function pushReq(apiKey: string) {
  return createMockRequest('POST', 'http://localhost/api/v2/telemetry/push', {
    headers: { Authorization: `Bearer ${apiKey}` },
    body: { nodeId: 'node-1', blockNumber: 100, peers: 5, isSyncing: false },
  });
}

describe('POST /api/v2/telemetry/push ownership (#552)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('200 when the key owns the target node', async () => {
    asNodeKey();
    mockQuery
      .mockResolvedValueOnce({ rows: [{ '?column?': 1 }], rowCount: 1 }) // ownership EXISTS
      .mockResolvedValueOnce({ rows: [{ idempotency_key: 'd_x' }], rowCount: 1 }) // #732 idempotency INSERT (first delivery)
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // nodes UPDATE
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }); // metrics_history INSERT
    const res = await POST(pushReq(NODE_KEY));
    expect(res.status).toBe(200);
    // ownership query must be bound to the KEY's node id, not rows[0] of an
    // unordered name match
    const [sql, params] = mockQuery.mock.calls[0] as [string, string[]];
    expect(sql).toContain('WHERE id = $2');
    expect(params).toEqual(['node-1', 'node-1']);
  });

  it('403 when the key does not own the target node', async () => {
    asNodeKey();
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 }); // ownership: no match
    const res = await POST(pushReq(NODE_KEY));
    expect(res.status).toBe(403);
  });

  it('master key bypasses the ownership check', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ idempotency_key: 'd_x' }], rowCount: 1 }) // #732 idempotency INSERT
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // nodes UPDATE
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }); // metrics_history INSERT
    const res = await POST(pushReq(MASTER_KEY));
    expect(res.status).toBe(200);
  });

  it('409 when persist matches no row (unknown or ambiguous name)', async () => {
    asNodeKey();
    mockQuery
      .mockResolvedValueOnce({ rows: [{ '?column?': 1 }], rowCount: 1 }) // ownership ok
      .mockResolvedValueOnce({ rows: [{ idempotency_key: 'd_x' }], rowCount: 1 }) // #732 idempotency INSERT
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }); // UPDATE refused by #544 ambiguity guard
    const res = await POST(pushReq(NODE_KEY));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe('NODE_UNRESOLVED');
  });

  it('401 without a token', async () => {
    const req = createMockRequest('POST', 'http://localhost/api/v2/telemetry/push', {
      body: { nodeId: 'node-1', blockNumber: 100 },
    });
    const res = await POST(req);
    expect(res.status).toBe(401);
  });
});
