/**
 * POST /api/v2/peers/inject — permission gate (#815).
 *
 * This route previously checked auth.valid only: any authenticated caller,
 * including a node-scoped key carrying only heartbeat/metrics/notifications
 * permissions, could trigger admin_addPeer against any fleet node's RPC.
 * It now requires 'admin', matching the identical blast radius already
 * gated on app/api/peers/ban and app/api/v1/nodes/[id] DELETE.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v2/peers/inject/route';
import { createAuthenticatedRequest, mockQuery, mockPgPool } from '@/lib/test-utils';

const ENODE = `enode://${'ab'.repeat(64)}@10.0.0.2:30303`;
const NODE_ID = '11111111-1111-1111-1111-111111111111';
// #965: rpc_url must be a public-looking address here — this file tests the
// admin-permission gate (#815), not the SSRF guard (see
// __tests__/api/peers-inject-ssrf.test.ts for that). Since POST
// /api/v2/peers/inject now routes through guardedFetch, a loopback address
// here would be refused before ever reaching the mocked fetch below.
const PUBLIC_RPC_URL = 'http://65.21.71.4:9999';

function mockNodeAndSideEffects() {
  mockQuery.mockImplementation((sql: string) => {
    if (sql.includes('FROM skynet.nodes') && sql.includes('rpc_url')) {
      return Promise.resolve({
        rows: [{ id: NODE_ID, name: 'node-a', rpc_url: PUBLIC_RPC_URL, client_type: 'geth' }],
        rowCount: 1,
      });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
}

describe('POST /api/v2/peers/inject — requires admin permission (#815)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ result: true }) })
    );
  });

  it('rejects a valid but non-admin API key (heartbeat/metrics only)', async () => {
    mockNodeAndSideEffects();
    // authenticateRequest resolves a non-master token via pool.query
    // (lib/auth.ts uses getPool() directly, not the lib/db `query` helper —
    // see __tests__/api/nodes-admin-gate.test.ts for the same convention):
    // first call is the api_keys permissions row, second is the
    // last_used_at touch.
    mockPgPool.query
      .mockResolvedValueOnce({
        rows: [{ node_id: 'node-x', permissions: ['heartbeat', 'metrics', 'notifications'] }],
      })
      .mockResolvedValueOnce({ rows: [] });

    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v2/peers/inject', {
      apiKey: 'node_scoped_heartbeat_key',
      body: { nodeId: NODE_ID, enodes: [ENODE] },
    });
    const res = await POST(req);
    expect(res.status).toBe(403);
  });

  it('still allows a master API key to inject peers (no regression)', async () => {
    mockNodeAndSideEffects();

    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v2/peers/inject', {
      body: { nodeId: NODE_ID, enodes: [ENODE] },
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.injected).toBe(1);
  });

  // #892: admin_addPeer has already been fired against the fleet RPC by the
  // time auditLog() runs — an external side effect with no transaction to
  // roll back, so this route stays best-effort rather than failing closed
  // (see services/audit-log.ts and the route comment). Failure must still
  // be visible: surfaced in the response and raised as a critical alert.
  it('#892: still reports success (peers were injected) but surfaces auditWarning + alerts when the audit write fails', async () => {
    mockNodeAndSideEffects();
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('FROM skynet.nodes') && sql.includes('rpc_url')) {
        return Promise.resolve({
          rows: [{ id: NODE_ID, name: 'node-a', rpc_url: PUBLIC_RPC_URL, client_type: 'geth' }],
          rowCount: 1,
        });
      }
      if (sql.includes('INSERT INTO skynet.audit_log')) {
        return Promise.reject(new Error('audit_log insert failed'));
      }
      return Promise.resolve({ rows: [], rowCount: 0 }); // includes the fallback alert insert
    });

    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v2/peers/inject', {
      body: { nodeId: NODE_ID, enodes: [ENODE] },
    });
    const res = await POST(req);
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.injected).toBe(1);
    expect(data.auditWarning).toMatch(/audit log entry failed to record/);

    const alertCall = mockQuery.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.alerts')
    );
    expect(alertCall).toBeDefined();
  });
});
