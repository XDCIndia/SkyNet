import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET as securityNodesGET } from '@/app/api/security/nodes/route';
import { POST as diagnosticsPOST } from '@/app/api/diagnostics/route';
import { POST as collectorPOST } from '@/app/api/collector/route';
import { GET as internalMetricsGET } from '@/app/api/internal/metrics/route';
import { GET as gatewayGET } from '@/app/api/gateway/[[...path]]/route';
import { POST as peersBanPOST, DELETE as peersBanDELETE } from '@/app/api/peers/ban/route';
import { createMockRequest, mockPgPool } from '@/lib/test-utils';

// #547: these routes checked only auth.valid, but anonymous public
// registration lets anyone mint a valid node-scoped key — so the gates were
// theater. All of them now require the `admin` permission.

const NODE_KEY = 'xdc_node_scoped_key';

function asNodeKey() {
  // authenticateRequest → skynet.api_keys lookup, then last_used_at touch
  mockPgPool.query
    .mockResolvedValueOnce({
      rows: [{ node_id: 'node-1', permissions: ['heartbeat', 'metrics', 'notifications', 'errors'] }],
    })
    .mockResolvedValueOnce({ rows: [] });
}

const authHeader = { Authorization: `Bearer ${NODE_KEY}` };

describe('admin gate on auth.valid-only sensitive routes (#547)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('GET /api/security/nodes → 403 for a node-scoped key', async () => {
    asNodeKey();
    const res = await securityNodesGET(
      createMockRequest('GET', 'http://localhost/api/security/nodes', { headers: authHeader })
    );
    expect(res.status).toBe(403);
  });

  it('POST /api/diagnostics → 403 for a node-scoped key', async () => {
    asNodeKey();
    const res = await diagnosticsPOST(
      createMockRequest('POST', 'http://localhost/api/diagnostics', {
        headers: authHeader,
        body: { nodeId: 'x', command: 'rpc_test' },
      })
    );
    expect(res.status).toBe(403);
  });

  it('POST /api/collector → 403 for a node-scoped key', async () => {
    asNodeKey();
    const res = await collectorPOST(
      createMockRequest('POST', 'http://localhost/api/collector', {
        headers: authHeader,
        body: { action: 'stop' },
      })
    );
    expect(res.status).toBe(403);
  });

  it('GET /api/internal/metrics → 403 for a node-scoped key', async () => {
    asNodeKey();
    const res = await internalMetricsGET(
      createMockRequest('GET', 'http://localhost/api/internal/metrics', { headers: authHeader })
    );
    expect(res.status).toBe(403);
  });

  it('GET /api/gateway/* → 403 for a node-scoped key', async () => {
    asNodeKey();
    const res = await gatewayGET(
      createMockRequest('GET', 'http://localhost/api/gateway/health', { headers: authHeader })
    );
    expect(res.status).toBe(403);
  });

  it('POST /api/peers/ban → 403 for a node-scoped key', async () => {
    asNodeKey();
    const res = await peersBanPOST(
      createMockRequest('POST', 'http://localhost/api/peers/ban', {
        headers: authHeader,
        body: { enode: 'enode://abc@1.2.3.4:30303' },
      })
    );
    expect(res.status).toBe(403);
  });

  it('DELETE /api/peers/ban → 403 for a node-scoped key', async () => {
    asNodeKey();
    const res = await peersBanDELETE(
      createMockRequest('DELETE', 'http://localhost/api/peers/ban?enode=enode://abc@1.2.3.4:30303', { headers: authHeader })
    );
    expect(res.status).toBe(403);
  });
});
