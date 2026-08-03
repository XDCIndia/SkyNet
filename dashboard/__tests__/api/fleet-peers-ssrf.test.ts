/**
 * GET /api/v2/fleet/peers — SSRF guard (#965).
 *
 * fetchAdminPeers() calls admin_peers on skynet.nodes.rpc_url — a
 * node-supplied value screened once at write time only. Unlike
 * app/api/v2/peers/inject (admin-gated, response only counted), this route
 * only requires auth.valid (any authenticated caller, including a
 * node-scoped key) and echoes the raw admin_peers response verbatim in
 * `peerLists` — a full-read SSRF oracle if left unguarded at fetch time.
 *
 * These tests exercise the real route handler + the real guardedFetch /
 * resolveTimeHostError implementation — only global.fetch is mocked.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v2/fleet/peers/route';
import { createAuthenticatedRequest, createMockRequest, mockQuery } from '@/lib/test-utils';

function mockFleetNode(rpcUrl: string | null) {
  mockQuery.mockResolvedValueOnce({
    rows: [
      {
        id: 'node-1',
        name: 'node-a',
        clientType: 'geth',
        enode: `enode://${'ab'.repeat(64)}@10.0.0.2:30303`,
        rpcUrl,
      },
    ],
  });
}

describe('GET /api/v2/fleet/peers — SSRF guard (#965)', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', mockFetch);
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ result: [] }),
    });
  });

  it('rejects unauthenticated requests with 401 and never queries an RPC', async () => {
    const res = await GET(createMockRequest('GET', 'http://localhost/api/v2/fleet/peers'));
    expect(res.status).toBe(401);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('refuses a loopback rpc_url without ever calling fetch', async () => {
    mockFleetNode('http://127.0.0.1:8545');

    const res = await GET(createAuthenticatedRequest('GET', 'http://localhost/api/v2/fleet/peers'));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.peerLists['node-1']).toEqual([]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('refuses the cloud metadata address without ever calling fetch', async () => {
    mockFleetNode('http://169.254.169.254/latest/meta-data/');

    const res = await GET(createAuthenticatedRequest('GET', 'http://localhost/api/v2/fleet/peers'));
    const data = await res.json();

    expect(data.peerLists['node-1']).toEqual([]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('refuses a private RFC1918 rpc_url without ever calling fetch', async () => {
    mockFleetNode('http://10.0.0.5:8545');

    const res = await GET(createAuthenticatedRequest('GET', 'http://localhost/api/v2/fleet/peers'));
    const data = await res.json();

    expect(data.peerLists['node-1']).toEqual([]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('does not let a redirect from an otherwise-valid rpc_url escape the guard', async () => {
    mockFleetNode('http://65.21.71.4:8545');
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 302,
      headers: new Headers({ Location: 'http://169.254.169.254/' }),
      json: async () => ({}),
    });

    const res = await GET(createAuthenticatedRequest('GET', 'http://localhost/api/v2/fleet/peers'));
    const data = await res.json();

    expect(data.peerLists['node-1']).toEqual([]);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('still allows a legitimate public rpc_url through and reflects its peer list', async () => {
    mockFleetNode('http://65.21.71.4:8545');
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ result: [{ id: 'deadbeef', name: 'geth/v1' }] }),
    });

    const res = await GET(createAuthenticatedRequest('GET', 'http://localhost/api/v2/fleet/peers'));
    const data = await res.json();

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(data.peerLists['node-1']).toEqual([{ id: 'deadbeef', name: 'geth/v1', caps: undefined, remoteAddress: undefined }]);
  });
});
