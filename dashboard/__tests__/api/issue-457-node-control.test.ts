/**
 * Issue #457 — unauthenticated node-control plane hardening.
 *
 * Covers the two v2 routes named in the issue:
 *  - POST /api/v2/nodes/:id/actions — fail-closed API key, rollback opt-in,
 *    no wildcard CORS default
 *  - POST /api/v2/peers/inject — auth required, fan-out capped, enode
 *    values validated before admin_addPeer fan-out
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  POST as nodeAction,
  OPTIONS as nodeActionOptions,
} from '@/app/api/v2/nodes/[id]/actions/route';
import { POST as injectPeers } from '@/app/api/v2/peers/inject/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const ACTION_KEY = 'dashboard_action_key_457';
const VALID_ENODE = (i: number) =>
  `enode://${'ab'.repeat(64)}@10.0.0.${i}:30303`;

function actionReq(body: Record<string, unknown>, apiKey?: string) {
  return createMockRequest('POST', 'http://localhost/api/v2/nodes/n1/actions', {
    body,
    headers: apiKey ? { 'X-API-Key': apiKey } : {},
  });
}

function stubNode() {
  // #818: /api/v2/nodes/:id/actions was migrated off its own ad-hoc `new
  // Pool()` to the shared queryOne()/query() helpers from '@/lib/db'. Both
  // route through the same mockQuery in test-utils.ts, and (per the
  // established convention here) it resolves to the already-unwrapped row —
  // matching what the real queryOne() returns — not a {rows: [...]} envelope.
  //
  // #965: host must be a public-looking address — this file tests API-key
  // auth and the rollback opt-in gate, not the SSRF guard (see
  // __tests__/api/node-actions-ssrf.test.ts for that). skyoneRequest() now
  // routes through guardedFetch, which would refuse a private/loopback host
  // before the mocked fetch below is ever called.
  mockQuery.mockResolvedValue({ id: 'n1', host: '65.21.71.4', client_type: 'geth', rpc_port: 8545 });
}

describe('v2/nodes/:id/actions (#457)', () => {
  const saved = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.DASHBOARD_API_KEY;
    delete process.env.DASHBOARD_ALLOW_ROLLBACK;
    delete process.env.CORS_ORIGINS;
  });

  afterEach(() => {
    process.env.DASHBOARD_API_KEY = saved.DASHBOARD_API_KEY;
    process.env.DASHBOARD_ALLOW_ROLLBACK = saved.DASHBOARD_ALLOW_ROLLBACK;
    process.env.CORS_ORIGINS = saved.CORS_ORIGINS;
    if (process.env.DASHBOARD_API_KEY === undefined) delete process.env.DASHBOARD_API_KEY;
    if (process.env.DASHBOARD_ALLOW_ROLLBACK === undefined) delete process.env.DASHBOARD_ALLOW_ROLLBACK;
    if (process.env.CORS_ORIGINS === undefined) delete process.env.CORS_ORIGINS;
    vi.unstubAllGlobals();
  });

  it('fails closed with 401 when DASHBOARD_API_KEY is unset', async () => {
    const res = await nodeAction(actionReq({ action: 'restart' }, 'anything'), {
      params: Promise.resolve({ id: 'n1' }),
    });
    expect(res.status).toBe(401);
  });

  it('rejects a wrong API key with 401', async () => {
    process.env.DASHBOARD_API_KEY = ACTION_KEY;
    const res = await nodeAction(actionReq({ action: 'restart' }, 'wrong_key_________457'), {
      params: Promise.resolve({ id: 'n1' }),
    });
    expect(res.status).toBe(401);
  });

  it('executes restart with the correct API key', async () => {
    process.env.DASHBOARD_API_KEY = ACTION_KEY;
    stubNode();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ result: 'ok' }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await nodeAction(actionReq({ action: 'restart' }, ACTION_KEY), {
      params: Promise.resolve({ id: 'n1' }),
    });
    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse((fetchMock.mock.calls[0] as any)[1].body);
    expect(body.method).toBe('skyone_restart');
  });

  it('blocks rollback unless DASHBOARD_ALLOW_ROLLBACK=true', async () => {
    process.env.DASHBOARD_API_KEY = ACTION_KEY;
    stubNode();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const res = await nodeAction(
      actionReq({ action: 'rollback', blockNumber: 100 }, ACTION_KEY),
      { params: Promise.resolve({ id: 'n1' }) }
    );
    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('allows rollback when DASHBOARD_ALLOW_ROLLBACK=true', async () => {
    process.env.DASHBOARD_API_KEY = ACTION_KEY;
    process.env.DASHBOARD_ALLOW_ROLLBACK = 'true';
    stubNode();
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ result: null }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await nodeAction(
      actionReq({ action: 'rollback', blockNumber: 100 }, ACTION_KEY),
      { params: Promise.resolve({ id: 'n1' }) }
    );
    expect(res.status).toBe(200);
    const body = JSON.parse((fetchMock.mock.calls[0] as any)[1].body);
    expect(body.method).toBe('debug_setHead');
    expect(body.params).toEqual(['0x64']);
  });

  it('emits no Access-Control-Allow-Origin by default (no wildcard)', async () => {
    const res = await nodeActionOptions();
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('honors an explicitly configured CORS_ORIGINS', async () => {
    process.env.CORS_ORIGINS = 'https://skynet.xdcindia.com';
    const res = await nodeActionOptions();
    expect(res.headers.get('access-control-allow-origin')).toBe(
      'https://skynet.xdcindia.com'
    );
  });
});

describe('v2/peers/inject (#457)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function mockInjectQueries(enodes: string[], snapshotEnodes: string[] = []) {
    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM skynet.nodes WHERE id')) {
        return {
          // #965: public-looking address — see the #965 comment on stubNode() above.
          rows: [{ id: 'n1', name: 'node1', rpc_url: 'http://65.21.71.4:8545', client_type: 'geth' }],
        };
      }
      if (sql.includes('FROM skynet.nodes n')) {
        return { rows: enodes.map((enode) => ({ enode, name: 'x', client_type: 'geth' })) };
      }
      if (sql.includes('peer_snapshots')) {
        return { rows: snapshotEnodes.map((enode) => ({ enode })) };
      }
      return { rows: [] }; // peer_injection_log insert
    });
  }

  it('returns 401 without an Authorization header', async () => {
    const req = createMockRequest('POST', 'http://localhost/api/v2/peers/inject', {
      body: { nodeId: 'n1' },
    });
    const res = await injectPeers(req);
    expect(res.status).toBe(401);
  });

  it('caps the admin_addPeer fan-out at 25 enodes', async () => {
    mockInjectQueries(Array.from({ length: 60 }, (_, i) => VALID_ENODE(i % 250)));
    const fetchMock = vi.fn(async () => ({ json: async () => ({ result: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    const req = createMockRequest('POST', 'http://localhost/api/v2/peers/inject', {
      body: { nodeId: 'n1' },
      headers: { Authorization: 'Bearer test_master_key_12345' },
    });
    const res = await injectPeers(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.total).toBe(25);
    expect(fetchMock).toHaveBeenCalledTimes(25);
  });

  it('writes a peer.inject audit entry (#812)', async () => {
    mockInjectQueries([VALID_ENODE(1), VALID_ENODE(2)]);
    vi.stubGlobal('fetch', vi.fn(async () => ({ json: async () => ({ result: true }) })));

    const req = createMockRequest('POST', 'http://localhost/api/v2/peers/inject', {
      body: { nodeId: 'n1' },
      headers: { Authorization: 'Bearer test_master_key_12345' },
    });
    const res = await injectPeers(req);
    expect(res.status).toBe(200);

    const auditCall = mockQuery.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.audit_log')
    );
    expect(auditCall).toBeDefined();
    const [, params] = auditCall as [string, any[]];
    expect(params[1]).toBe('peer.inject');
    expect(params[3]).toBe('n1');
  });

  it('skips malformed enode values instead of sending them to the node RPC', async () => {
    mockInjectQueries([
      VALID_ENODE(1),
      'not-an-enode',
      'enode://tooshort@10.0.0.2:30303',
      'javascript:alert(1)',
      VALID_ENODE(2),
    ]);
    const fetchMock = vi.fn(async () => ({ json: async () => ({ result: true }) }));
    vi.stubGlobal('fetch', fetchMock);

    const req = createMockRequest('POST', 'http://localhost/api/v2/peers/inject', {
      body: { nodeId: 'n1' },
      headers: { Authorization: 'Bearer test_master_key_12345' },
    });
    const res = await injectPeers(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.total).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const call of fetchMock.mock.calls) {
      const rpcBody = JSON.parse((call as any)[1].body);
      expect(rpcBody.params[0]).toMatch(/^enode:\/\/[0-9a-fA-F]{128}@/);
    }
  });
});
