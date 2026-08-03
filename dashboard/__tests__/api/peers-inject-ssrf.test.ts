/**
 * POST /api/v2/peers/inject — SSRF guard (#965).
 *
 * rpc_url comes from skynet.nodes.rpc_url — screened once at write time
 * only. This route is admin-gated (#815) but still fetches an
 * operator-supplied host at call time on every admin_addPeer, so it must go
 * through guardedFetch()'s resolve-time re-check (DNS-rebinding window) and
 * refuse redirects, exactly like the already-converted diagnostics route.
 *
 * These tests exercise the real route handler + the real guardedFetch /
 * resolveTimeHostError implementation — only the network boundary
 * (global.fetch) is mocked, never the guard itself.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v2/peers/inject/route';
import { createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';

const ENODE = `enode://${'ab'.repeat(64)}@10.0.0.2:30303`;
const NODE_ID = '22222222-2222-2222-2222-222222222222';

function mockNodeWithRpcUrl(rpcUrl: string) {
  mockQuery.mockImplementation((sql: string) => {
    if (sql.includes('FROM skynet.nodes') && sql.includes('rpc_url')) {
      return Promise.resolve({
        rows: [{ id: NODE_ID, name: 'node-a', rpc_url: rpcUrl, client_type: 'geth' }],
        rowCount: 1,
      });
    }
    return Promise.resolve({ rows: [], rowCount: 0 });
  });
}

describe('POST /api/v2/peers/inject — SSRF guard (#965)', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', mockFetch);
    mockFetch.mockResolvedValue({ status: 200, json: async () => ({ result: true }) });
  });

  it('refuses a loopback rpc_url without ever calling fetch, and counts it as a failed injection', async () => {
    mockNodeWithRpcUrl('http://127.0.0.1:8545');

    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v2/peers/inject', {
      body: { nodeId: NODE_ID, enodes: [ENODE] },
    });
    const res = await POST(req);

    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.success).toBe(true);
    expect(data.injected).toBe(0);
    expect(data.failed).toBe(1);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('refuses the cloud metadata address without ever calling fetch', async () => {
    mockNodeWithRpcUrl('http://169.254.169.254/latest/meta-data/');

    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v2/peers/inject', {
      body: { nodeId: NODE_ID, enodes: [ENODE] },
    });
    const res = await POST(req);

    const data = await res.json();
    expect(data.injected).toBe(0);
    expect(data.failed).toBe(1);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('refuses a private RFC1918 rpc_url without ever calling fetch', async () => {
    mockNodeWithRpcUrl('http://192.168.1.50:8545');

    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v2/peers/inject', {
      body: { nodeId: NODE_ID, enodes: [ENODE] },
    });
    const res = await POST(req);

    const data = await res.json();
    expect(data.injected).toBe(0);
    expect(data.failed).toBe(1);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('does not let a redirect from an otherwise-valid rpc_url escape the guard', async () => {
    mockNodeWithRpcUrl('http://65.21.71.4:8545');
    mockFetch.mockResolvedValueOnce({
      status: 302,
      headers: new Headers({ Location: 'http://169.254.169.254/' }),
      json: async () => ({}),
    });

    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v2/peers/inject', {
      body: { nodeId: NODE_ID, enodes: [ENODE] },
    });
    const res = await POST(req);

    const data = await res.json();
    expect(data.injected).toBe(0);
    expect(data.failed).toBe(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('still allows a legitimate public rpc_url through to fetch', async () => {
    mockNodeWithRpcUrl('http://65.21.71.4:8545');

    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v2/peers/inject', {
      body: { nodeId: NODE_ID, enodes: [ENODE] },
    });
    const res = await POST(req);

    const data = await res.json();
    expect(data.injected).toBe(1);
    expect(data.failed).toBe(0);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
