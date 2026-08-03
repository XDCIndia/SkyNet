import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v2/telemetry/report/route';
import { createMockRequest, mockPgPool, mockQuery } from '@/lib/test-utils';

// #1062: this route performed two writes to skynet.community_nodes with
// ZERO authentication. lib/csrf.ts's Bearer-header CSRF exemption (#304)
// assumes "the route's own authenticateRequest() still validates the Bearer
// value" — this route never called it, so `Authorization: Bearer anything`
// (the value was never checked) bypassed CSRF and then hit a handler with
// no auth behind it. A plain POST with no Authorization header returned 403
// CSRF_INVALID_ORIGIN — proving CSRF was the *only* gate, not authentication.
//
// Fixed by requiring the same node-scoped API-key credential the sibling
// /api/v1/nodes/[id]/heartbeat and /api/v2/telemetry/push (#535) routes use:
// authenticateRequest() + hasPermission(auth, 'metrics').
//
// These tests were run against the pre-fix route (restored from git, then
// reverted) and confirmed to fail without the fix — see the PR description.

const NODE_KEY = 'xdc_node_scoped_key';
const MASTER_KEY = 'test_master_key_12345';
const ENDPOINT = 'http://localhost/api/v2/telemetry/report';

const REPORT_BODY = {
  nodeName: 'community-node-1',
  clientType: 'geth',
  chainId: 50,
  blockNumber: 12345,
  peerCount: 8,
  version: 'geth/v1.0.0',
};

/** Queue the two DB round-trips authenticateRequest() makes for a valid node-scoped key. */
function asNodeKey(permissions = ['metrics']) {
  mockPgPool.query
    .mockResolvedValueOnce({ rows: [{ node_id: 'node-1', permissions }] }) // api_keys lookup
    .mockResolvedValueOnce({ rows: [] }); // last_used_at update
}

function post(
  apiKey: string | null,
  opts: { body?: unknown; ip?: string } = {}
) {
  const { body = REPORT_BODY, ip } = opts;
  const req = createMockRequest('POST', ENDPOINT, {
    headers: {
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...(ip ? { 'x-forwarded-for': ip } : {}),
    },
    body: body as Record<string, unknown>,
  });
  return POST(req);
}

describe('POST /api/v2/telemetry/report auth (#1062)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('401 without any Authorization header — the pre-fix bypass entry point', async () => {
    const res = await post(null, { ip: '203.0.113.1' });
    expect(res.status).toBe(401);
    // Never reaches the rate limiter or the DB — auth is checked first.
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('401 for `Authorization: Bearer anything` — the exact #1062 attacker request, now actually validated', async () => {
    // Pre-fix, this request bypassed CSRF (lib/csrf.ts:76-79, any non-empty
    // Bearer value) and hit a handler with no auth, so the write went
    // through. Post-fix, authenticateRequest() looks the token up and finds
    // no matching row — the value IS now checked.
    mockPgPool.query.mockResolvedValueOnce({ rows: [] }); // no matching api_keys row
    const res = await post('anything', { ip: '203.0.113.2' });
    expect(res.status).toBe(401);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('403 when an authenticated node key lacks the metrics permission', async () => {
    asNodeKey(['heartbeat']); // valid key, wrong permission
    const res = await post(NODE_KEY, { ip: '203.0.113.3' });
    expect(res.status).toBe(403);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('200 when a node-scoped key with metrics permission reports', async () => {
    asNodeKey(['metrics']);
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 }); // INSERT ... ON CONFLICT
    const res = await post(NODE_KEY, { ip: '203.0.113.4' });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
  });

  it('200 when a master key reports (wildcard permission bypasses the metrics check)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 });
    const res = await post(MASTER_KEY, { ip: '203.0.113.5' });
    expect(res.status).toBe(200);
  });

  it('400 for a valid, authenticated caller that omits required fields', async () => {
    asNodeKey(['metrics']);
    const res = await post(NODE_KEY, {
      ip: '203.0.113.6',
      body: { peerCount: 1 }, // missing nodeName/clientType/chainId
    });
    expect(res.status).toBe(400);
  });

  it('still enforces the pre-existing 1/min per-IP rate limit for authenticated callers', async () => {
    asNodeKey(['metrics']);
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 1 });
    const first = await post(NODE_KEY, { ip: '203.0.113.7' });
    expect(first.status).toBe(200);

    asNodeKey(['metrics']);
    const second = await post(NODE_KEY, { ip: '203.0.113.7' });
    expect(second.status).toBe(429);
  });
});
