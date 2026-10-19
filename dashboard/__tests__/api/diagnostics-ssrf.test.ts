import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST as diagnosticsPOST } from '@/app/api/v1/diagnostics/route';
import { createAuthenticatedRequest, createMockRequest, mockQuery } from '@/lib/test-utils';

// Issue #162 / PROD-READINESS H1: POST /api/diagnostics must not fetch
// private/internal URLs from node.host, even for admin callers.

describe('POST /api/diagnostics SSRF guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ result: null }) }));
    mockQuery.mockResolvedValue({ rows: [] });
  });

  it('rejects unauthenticated requests with 401', async () => {
    const res = await diagnosticsPOST(
      createMockRequest('POST', 'http://localhost/api/diagnostics', {
        body: { nodeId: 'node-1', command: 'health_check' },
      })
    );
    expect(res.status).toBe(401);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('blocks AWS metadata service URLs before any fetch', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 'node-1', host: 'http://169.254.169.254/latest/meta-data/' }],
    });

    const res = await diagnosticsPOST(
      createAuthenticatedRequest('POST', 'http://localhost/api/diagnostics', {
        body: { nodeId: 'node-1', command: 'health_check' },
      })
    );

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/Invalid node host URL/i);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('blocks loopback URLs before any fetch', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 'node-1', host: 'http://127.0.0.1:8545' }],
    });

    const res = await diagnosticsPOST(
      createAuthenticatedRequest('POST', 'http://localhost/api/diagnostics', {
        body: { nodeId: 'node-1', command: 'health_check' },
      })
    );

    expect(res.status).toBe(400);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('blocks private RFC1918 URLs before any fetch', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 'node-1', host: 'http://192.168.1.50:8545' }],
    });

    const res = await diagnosticsPOST(
      createAuthenticatedRequest('POST', 'http://localhost/api/diagnostics', {
        body: { nodeId: 'node-1', command: 'health_check' },
      })
    );

    expect(res.status).toBe(400);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('allows public RPC URLs and performs the diagnostic fetch', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 'node-1', host: 'http://example.com:8545' }],
    });

    const res = await diagnosticsPOST(
      createAuthenticatedRequest('POST', 'http://localhost/api/diagnostics', {
        body: { nodeId: 'node-1', command: 'health_check' },
      })
    );

    expect(res.status).toBe(200);
    expect(globalThis.fetch).toHaveBeenCalled();
    const firstCall = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(firstCall?.[0]).toBe('http://example.com:8545');
  });
});
