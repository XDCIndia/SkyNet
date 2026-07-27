/**
 * Route tests for POST/GET /api/v2/admin/broadcasts (EPIC #499):
 * admin gate, foundation HMAC signature enforcement, audit logging, and the
 * create → fan-out → dispatch happy path (DB via mockQuery, delivery drivers
 * mocked at the alert-delivery boundary).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { POST, GET } from '@/app/api/v2/admin/broadcasts/route';
import { signBlastBody } from '@/lib/blast';
import { createMockRequest, mockQuery, mockPgPool } from '@/lib/test-utils';

vi.mock('@/lib/alert-delivery', () => ({
  sendTelegramAlert: vi.fn().mockResolvedValue(true),
  sendWebhookAlertDurable: vi.fn().mockResolvedValue(true),
}));

vi.mock('@/lib/websocket', () => ({
  broadcastAlert: vi.fn(),
}));

const ADMIN_KEY = 'test_master_key_12345';
const SECRET = 'foundation-test-secret';

const PAYLOAD = {
  title: 'Upgrade to XDC v2.6.8',
  body: 'Mandatory security patch before epoch N',
  severity: 'critical',
};

function signedRequest(
  body: Record<string, unknown>,
  opts: { signature?: string | null; apiKey?: string | null } = {}
): ReturnType<typeof createMockRequest> {
  const headers: Record<string, string> = {};
  if (opts.apiKey !== null) headers.Authorization = `Bearer ${opts.apiKey ?? ADMIN_KEY}`;
  if (opts.signature) headers['x-skynet-blast-signature'] = opts.signature;
  return createMockRequest('POST', 'http://localhost/api/v2/admin/broadcasts', {
    headers,
    body,
  });
}

/** Route every statement the happy path issues. */
function routeHappyPath() {
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('INSERT INTO skynet.broadcasts')) {
      return {
        rows: [
          {
            id: 42,
            title: PAYLOAD.title,
            body: PAYLOAD.body,
            severity: 'critical',
            link: null,
            starts_at: new Date().toISOString(),
            ends_at: null,
            created_by: 'admin',
            created_at: new Date().toISOString(),
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('INSERT INTO skynet.broadcast_deliveries')) {
      return { rows: [], rowCount: 4 };
    }
    // pending deliveries (none left to attempt), silences, audit insert,
    // sent_at stamp — all no-op
    return { rows: [], rowCount: 0 };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.BLAST_SIGNING_SECRET = SECRET;
});

afterEach(() => {
  delete process.env.BLAST_SIGNING_SECRET;
});

describe('POST /api/v2/admin/broadcasts — auth + signature gate (#499)', () => {
  it('rejects unauthenticated requests with 401', async () => {
    routeHappyPath();
    const res = await POST(signedRequest(PAYLOAD, { apiKey: null, signature: 'sha256=x' }));
    expect(res.status).toBe(401);
  });

  it('rejects a node-scoped (non-admin) key with 403', async () => {
    // authenticateRequest → skynet.api_keys lookup, then last_used_at touch
    mockPgPool.query
      .mockResolvedValueOnce({ rows: [{ node_id: 'node-1', permissions: ['heartbeat'] }] })
      .mockResolvedValueOnce({ rows: [] });

    const res = await POST(
      signedRequest(PAYLOAD, { apiKey: 'xdc_node_scoped_key', signature: 'sha256=x' })
    );
    expect(res.status).toBe(403);
  });

  it('rejects an unsigned admin request when BLAST_SIGNING_SECRET is set', async () => {
    routeHappyPath();
    const res = await POST(signedRequest(PAYLOAD, { signature: null }));
    expect(res.status).toBe(401);
    const json = await res.json();
    expect(json.error).toMatch(/signature/i);
  });

  it('rejects a bad signature with 401', async () => {
    routeHappyPath();
    const res = await POST(signedRequest(PAYLOAD, { signature: signBlastBody('wrong', '{}') }));
    expect(res.status).toBe(401);
  });

  it('rejects a valid signature over a tampered body', async () => {
    routeHappyPath();
    const sig = signBlastBody(SECRET, JSON.stringify({ ...PAYLOAD, body: 'different' }));
    const res = await POST(signedRequest(PAYLOAD, { signature: sig }));
    expect(res.status).toBe(401);
  });
});

describe('POST /api/v2/admin/broadcasts — happy path (#499)', () => {
  it('creates the broadcast, fans out, dispatches and audit-logs', async () => {
    routeHappyPath();
    const signature = signBlastBody(SECRET, JSON.stringify(PAYLOAD));

    const res = await POST(signedRequest(PAYLOAD, { signature }));

    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.data.broadcast.id).toBe(42);
    expect(json.data.delivery).toEqual({ deliveries: 0, sent: 0, failed: 0, silenced: 0 });

    // Fan-out insert happened for broadcast 42
    const fanout = mockQuery.mock.calls.find(([sql]) =>
      sql.includes('INSERT INTO skynet.broadcast_deliveries')
    );
    expect(fanout?.[1]).toEqual([42]);

    // Dispatch was audit-logged
    const audit = mockQuery.mock.calls.find(([sql]) => sql.includes('INSERT INTO skynet.audit_log'));
    expect(audit).toBeDefined();
    expect(audit?.[1]?.[1]).toBe('broadcast.dispatch');
    expect(audit?.[1]?.[3]).toBe('42');
  });

  it('accepts an unsigned request only when BLAST_SIGNING_SECRET is unset', async () => {
    delete process.env.BLAST_SIGNING_SECRET;
    routeHappyPath();

    const res = await POST(signedRequest(PAYLOAD, { signature: null }));
    expect(res.status).toBe(201);
  });

  it('rejects invalid payloads with 400 (after the signature check)', async () => {
    routeHappyPath();
    const bad = { title: '', body: 'b' };
    const signature = signBlastBody(SECRET, JSON.stringify(bad));

    const res = await POST(signedRequest(bad, { signature }));
    expect(res.status).toBe(400);
  });
});

describe('GET /api/v2/admin/broadcasts (#499)', () => {
  it('requires admin', async () => {
    const res = await GET(
      createMockRequest('GET', 'http://localhost/api/v2/admin/broadcasts')
    );
    expect(res.status).toBe(401);
  });

  it('lists broadcasts with per-status delivery counts', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: 42, title: PAYLOAD.title, pending: '0', sent: '4', failed: '0', acked: '0' }],
      rowCount: 1,
    });

    const res = await GET(
      createMockRequest('GET', 'http://localhost/api/v2/admin/broadcasts', {
        headers: { Authorization: `Bearer ${ADMIN_KEY}` },
      })
    );

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data).toHaveLength(1);
    expect(json.data[0].sent).toBe('4');
  });
});
