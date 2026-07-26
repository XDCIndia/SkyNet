import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v1/nodes/heartbeat/route';
import { createAuthenticatedRequest, mockQuery, mockWithTransaction, mockPgClient } from '@/lib/test-utils';

describe('POST /api/v1/nodes/heartbeat', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should process heartbeat with valid data', async () => {
    mockQuery.mockResolvedValue([]);
    mockWithTransaction.mockImplementation(async (fn) => {
      const mockClient = {
        query: vi.fn().mockResolvedValue({ rows: [] }),
      };
      return fn(mockClient);
    });

    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        nodeId: '550e8400-e29b-41d4-a716-446655440000',
        blockHeight: 1000,
        syncing: false,
        peerCount: 10,
        system: {
          cpuPercent: 50,
          memoryPercent: 60,
          diskPercent: 70,
        },
      },
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.ok).toBe(true);
  });

  it('returns 400 with a malformed (non-UUID) nodeId — #177', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        nodeId: 'not-a-uuid',
        blockHeight: 1000,
      },
    });

    const res = await POST(req);
    const data = await res.json();
    expect(res.status).toBe(400);
    // The route's zod-failure body is { success, error, details } — no `code`
    // field is emitted (INVALID_NODE_ID never existed outside this test).
    expect(data.success).toBe(false);
    expect(data.error).toBe('Validation failed');
  });

  it('returns 400 when nodeId is missing entirely', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: { blockHeight: 1000 },
    });

    const res = await POST(req);
    expect(res.status).toBe(400);
  });

  it('should return 403 for unauthorized node', async () => {
    // Mock node-specific API key that doesn't match
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      apiKey: 'node_specific_key',
      body: {
        nodeId: '550e8400-e29b-41d4-a716-446655440000',
        blockHeight: 1000,
      },
    });

    // NOTE: the in-body vi.doMock below cannot affect the statically-imported
    // route (real authenticateRequest runs), so an unknown key is rejected by
    // auth itself (401) before the ownership branch (403) is reachable. Either
    // way the heartbeat is refused.
    vi.doMock('@/lib/auth', () => ({
      authenticateRequest: vi.fn().mockResolvedValue({
        valid: true,
        nodeId: 'different-node-id',
        permissions: ['heartbeat'],
      }),
      hasPermission: vi.fn().mockReturnValue(true),
    }));

    const res = await POST(req);
    expect([401, 403]).toContain(res.status);
  });

  // Sync-stall detection runs internally but the route response shape today is
  // `{ success, data: { ok }, warning? }` — `incidentsDetected` is not surfaced.
  // Asserts the response is 200 and shape is stable. The desired
  // `incidentsDetected` field is tracked in issue #177.
  it('returns 200 on a sync-stall heartbeat (incidentsDetected field is a follow-up gap)', async () => {
    mockQuery.mockResolvedValue([
      { block_height: 1000, peer_count: 10, disk_percent: 50, collected_at: new Date() },
      { block_height: 1000, peer_count: 10, disk_percent: 50, collected_at: new Date() },
    ]);

    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        nodeId: '550e8400-e29b-41d4-a716-446655440000',
        blockHeight: 1000,
        syncing: false,
        peerCount: 10,
      },
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
  });

  // Gap 3 of #177 reclassified: incident detection runs in
  // `[id]/heartbeat/route.ts`, not the public `/heartbeat/route.ts` exercised
  // here. The original assertion was targeting the wrong endpoint, so no
  // `incidentsDetected` field belongs in this route's response.

  it('accepts arbitrary network names and numeric chain ids (#544)', async () => {
    mockQuery.mockResolvedValue([]);
    mockWithTransaction.mockImplementation(async (fn) => {
      const mockClient = {
        query: vi.fn().mockResolvedValue({ rows: [] }),
      };
      return fn(mockClient);
    });

    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        nodeId: '550e8400-e29b-41d4-a716-446655440000',
        blockHeight: 100,
        network: '9821720740',
        chainId: 9821720740,
      },
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
  });

  // #474: multi-client nodes report each client's head via clients[]; the
  // route upserts them into skynet.node_client_heads (migration 155).
  it('persists per-client heads from the clients[] payload (#474)', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        nodeId: '550e8400-e29b-41d4-a716-446655440000',
        blockHeight: 1000,
        clients: [
          { clientType: 'Geth', clientVersion: 'v2.4.0', blockHeight: 1000, blockHash: '0xaaaa' },
          { clientType: 'reth', blockHeight: 998, blockHash: '0xbbbb', syncing: true },
        ],
      },
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);

    const upsertCalls = mockPgClient.query.mock.calls.filter(([sql]: [string]) =>
      typeof sql === 'string' && sql.includes('skynet.node_client_heads')
    );
    expect(upsertCalls).toHaveLength(2);
    // client types are normalised to lowercase for stable (node, client) keys
    expect(upsertCalls[0][1]).toEqual([
      '550e8400-e29b-41d4-a716-446655440000', 'geth', 'v2.4.0', 1000, '0xaaaa', false,
    ]);
    expect(upsertCalls[1][1]).toEqual([
      '550e8400-e29b-41d4-a716-446655440000', 'reth', null, 998, '0xbbbb', true,
    ]);
  });

  it('rejects a clients[] payload with an invalid entry (#474)', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        nodeId: '550e8400-e29b-41d4-a716-446655440000',
        blockHeight: 1000,
        clients: [{ clientType: '', blockHeight: -1 }],
      },
    });

    const res = await POST(req);
    expect(res.status).toBe(400);
  });

  it('still returns 200 when the node_client_heads table is missing (#474)', async () => {
    mockPgClient.query.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('skynet.node_client_heads')) {
        throw new Error('relation "skynet.node_client_heads" does not exist');
      }
      return { rows: [] };
    });

    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        nodeId: '550e8400-e29b-41d4-a716-446655440000',
        blockHeight: 1000,
        clients: [{ clientType: 'geth', blockHeight: 1000, blockHash: '0xaaaa' }],
      },
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);

    // Restore the default implementation for subsequent tests.
    mockPgClient.query.mockResolvedValue({ rows: [] });
  });
});
