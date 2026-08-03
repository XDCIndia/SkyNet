/**
 * POST /api/v2/nodes/:id/actions — SSRF guard (#965).
 *
 * skyoneRequest() builds `http://${node.host}:${port}` from
 * skynet.nodes.host — screened once at write time only — and reflects the
 * raw RPC result back to the caller. Every action here is destructive
 * (container restart/resync, debug_setHead rollback, admin_addPeer), so a
 * refusal must block the call outright rather than degrade to a generic
 * upstream error.
 *
 * These tests exercise the real route handler + the real guardedFetch /
 * resolveTimeHostError implementation — only global.fetch is mocked.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { POST as nodeAction } from '@/app/api/v2/nodes/[id]/actions/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const ACTION_KEY = 'dashboard_action_key_965';

function actionReq(body: Record<string, unknown>) {
  return createMockRequest('POST', 'http://localhost/api/v2/nodes/n1/actions', {
    body,
    headers: { 'X-API-Key': ACTION_KEY },
  });
}

function stubNode(host: string) {
  mockQuery.mockResolvedValue({ id: 'n1', host, client_type: 'geth', rpc_port: 8545 });
}

describe('POST /api/v2/nodes/:id/actions — SSRF guard (#965)', () => {
  const saved = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DASHBOARD_API_KEY = ACTION_KEY;
  });

  afterEach(() => {
    process.env.DASHBOARD_API_KEY = saved.DASHBOARD_API_KEY;
    if (process.env.DASHBOARD_API_KEY === undefined) delete process.env.DASHBOARD_API_KEY;
    vi.unstubAllGlobals();
  });

  it('refuses a loopback node.host without ever calling fetch, surfaced as 400', async () => {
    stubNode('127.0.0.1');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const res = await nodeAction(actionReq({ action: 'restart' }), {
      params: Promise.resolve({ id: 'n1' }),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/egress refused/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses the cloud metadata address without ever calling fetch', async () => {
    stubNode('169.254.169.254');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const res = await nodeAction(actionReq({ action: 'restart' }), {
      params: Promise.resolve({ id: 'n1' }),
    });

    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a private RFC1918 node.host without ever calling fetch', async () => {
    stubNode('10.0.0.9');
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const res = await nodeAction(actionReq({ action: 'restart' }), {
      params: Promise.resolve({ id: 'n1' }),
    });

    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not let a redirect from an otherwise-valid host escape the guard', async () => {
    stubNode('65.21.71.4');
    const fetchMock = vi.fn(async () => ({
      status: 302,
      headers: new Headers({ Location: 'http://169.254.169.254/' }),
      json: async () => ({}),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await nodeAction(actionReq({ action: 'restart' }), {
      params: Promise.resolve({ id: 'n1' }),
    });

    expect(res.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('still allows a legitimate public node.host through to fetch', async () => {
    stubNode('65.21.71.4');
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ result: 'ok' }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await nodeAction(actionReq({ action: 'restart' }), {
      params: Promise.resolve({ id: 'n1' }),
    });

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
