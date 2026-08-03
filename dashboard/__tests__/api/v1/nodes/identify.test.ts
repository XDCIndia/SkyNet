import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { POST } from '@/app/api/v1/nodes/identify/route';
import { createMockRequest, mockWithTransaction } from '@/lib/test-utils';
import { extractFingerprintIp } from '@/lib/fingerprint';
import { hashApiKey } from '@/lib/api-keys';

describe('extractFingerprintIp (#534)', () => {
  it('parses coinbase@IP:client:network', () => {
    expect(extractFingerprintIp('0xabc123@203.0.113.10:geth:mainnet')).toBe('203.0.113.10');
  });

  it('parses bare @IP (no client/network suffix)', () => {
    expect(extractFingerprintIp('@198.51.100.7')).toBe('198.51.100.7');
  });

  it('parses name@IP:client:network', () => {
    expect(extractFingerprintIp('curltest@10.0.0.5:geth:mainnet')).toBe('10.0.0.5');
  });

  it('returns null without an @ separator', () => {
    expect(extractFingerprintIp('203.0.113.10')).toBeNull();
  });

  it('returns null for empty IP component', () => {
    expect(extractFingerprintIp('coinbase@')).toBeNull();
  });
});

// ── POST /api/v1/nodes/identify (#419) ───────────────────────────────────────
//
// Public endpoint (no auth) used by the SkyOne agent for auto-registration
// and credential recovery. `withTransaction` is mocked; the mock client
// records every query so tests can assert on the SQL parameter sequence.

const PUBLIC_IP = '65.21.27.213';
const FINGERPRINT = `0xabc123@${PUBLIC_IP}:geth:mainnet`;

function validBody(overrides: Record<string, unknown> = {}) {
  return {
    fingerprint: FINGERPRINT,
    clientType: 'geth',
    network: 'mainnet',
    ...overrides,
  };
}

// Run the mocked transaction with a client whose query() resolves the given
// responses in order. Returns the recorded calls for assertions.
async function runTransaction(responses: Array<{ rows: unknown[] }>) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  mockWithTransaction.mockImplementation(async (fn: any) => {
    const mockClient = {
      query: vi.fn().mockImplementation((sql: string, params: unknown[]) => {
        calls.push({ sql, params });
        const next = responses.shift();
        if (!next) throw new Error(`unexpected query: ${sql}`);
        return Promise.resolve(next);
      }),
    };
    return fn(mockClient);
  });
  return calls;
}

describe('POST /api/v1/nodes/identify', () => {
  const ORIGINAL_TRUST_PROXY_HOPS = process.env.RATE_LIMIT_TRUST_PROXY_HOPS;

  beforeEach(() => {
    vi.clearAllMocks();
    // #1046: lib/rate-limiter.ts getClientIP() no longer trusts X-Forwarded-
    // For/X-Real-IP unless a trusted proxy hop count is configured — this
    // route's fingerprint IP-match check (#534) relies on getClientIP
    // reflecting the peer IP our nginx front resolves in production, which
    // is exactly the RATE_LIMIT_TRUST_PROXY_HOPS=1 case.
    process.env.RATE_LIMIT_TRUST_PROXY_HOPS = '1';
  });

  afterEach(() => {
    if (ORIGINAL_TRUST_PROXY_HOPS === undefined) {
      delete process.env.RATE_LIMIT_TRUST_PROXY_HOPS;
    } else {
      process.env.RATE_LIMIT_TRUST_PROXY_HOPS = ORIGINAL_TRUST_PROXY_HOPS;
    }
  });

  it('auto-registers a new node for a valid fingerprint', async () => {
    const nodeId = '550e8400-e29b-41d4-a716-446655440000';
    const calls = await runTransaction([
      { rows: [] }, // SELECT by fingerprint → no existing node
      { rows: [{ id: nodeId, name: 'xdc-geth-abc', created_at: new Date() }] }, // INSERT node
      { rows: [] }, // INSERT api_keys
      { rows: [] }, // UPDATE agent_key
    ]);

    const req = createMockRequest('POST', '/api/v1/nodes/identify', {
      body: validBody(),
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(201);
    expect(data.success).toBe(true);
    expect(data.data.nodeId).toBe(nodeId);
    expect(data.data.isNew).toBe(true);
    expect(data.data.apiKey).toMatch(/^xdc_[0-9a-f]{64}$/);
    // Fingerprint and extracted host IP are stored on the new node row.
    const insert = calls.find((c) => c.sql.includes('INSERT INTO skynet.nodes'));
    expect(insert?.params).toContain(FINGERPRINT);
    expect(insert?.params).toContain(PUBLIC_IP);
  });

  // #975: the mint path must store the API key hash-only in
  // skynet.api_keys.key_hash. skynet.nodes.agent_key keeping a plaintext
  // copy is a separately-documented, out-of-scope residual exposure — this
  // only guards the api_keys row itself.
  it('#975: mints the api_keys row hash-only — key_hash = hashApiKey(apiKey), key column untouched', async () => {
    const nodeId = '880e8400-e29b-41d4-a716-446655440000';
    const calls = await runTransaction([
      { rows: [] }, // SELECT by fingerprint → no existing node
      { rows: [{ id: nodeId, name: 'xdc-geth-abc', created_at: new Date() }] }, // INSERT node
      { rows: [] }, // INSERT api_keys
      { rows: [] }, // UPDATE agent_key
    ]);

    const req = createMockRequest('POST', '/api/v1/nodes/identify', {
      body: validBody(),
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(201);
    const returnedApiKey = data.data.apiKey as string;
    expect(returnedApiKey).toMatch(/^xdc_[0-9a-f]{64}$/);

    const apiKeysInsert = calls.find((c) => c.sql.includes('INSERT INTO skynet.api_keys'));
    expect(apiKeysInsert?.sql).toMatch(/key_hash/);
    expect(apiKeysInsert?.params).toContain(hashApiKey(returnedApiKey));
    expect(apiKeysInsert?.params).not.toContain(returnedApiKey);
  });

  it('recovers an existing node by fingerprint when the peer IP matches', async () => {
    const nodeId = '660e8400-e29b-41d4-a716-446655440000';
    await runTransaction([
      {
        rows: [{
          id: nodeId,
          name: 'recovered-node',
          agent_key: 'xdc_existingkey',
          fingerprint: FINGERPRINT,
        }],
      }, // SELECT by fingerprint → existing node
      { rows: [] }, // UPDATE network
      { rows: [] }, // UPDATE client info
    ]);

    const req = createMockRequest('POST', '/api/v1/nodes/identify', {
      body: validBody(),
      headers: { 'x-forwarded-for': PUBLIC_IP },
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.nodeId).toBe(nodeId);
    expect(data.data.name).toBe('recovered-node');
    expect(data.data.apiKey).toBe('xdc_existingkey');
    expect(data.data.isNew).toBe(false);
  });

  it('rejects recovery when the peer IP does not match the fingerprint (#534)', async () => {
    await runTransaction([
      {
        rows: [{
          id: '660e8400-e29b-41d4-a716-446655440000',
          name: 'victim-node',
          agent_key: 'xdc_victimkey',
          fingerprint: FINGERPRINT,
        }],
      },
    ]);

    const req = createMockRequest('POST', '/api/v1/nodes/identify', {
      body: validBody(),
      headers: { 'x-forwarded-for': '198.51.100.7' }, // attacker IP
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(403);
    expect(data.success).toBe(false);
    expect(data.error).toBe('Identity verification failed');
    expect(JSON.stringify(data)).not.toContain('xdc_victimkey');
  });

  it('returns 400 when fingerprint is missing', async () => {
    const req = createMockRequest('POST', '/api/v1/nodes/identify', {
      body: { clientType: 'geth', network: 'mainnet' },
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(400);
    expect(data.success).toBe(false);
    expect(data.error).toBe('Validation failed');
  });

  it('returns 400 for an invalid name (too short / bad characters)', async () => {
    for (const name of ['ab', 'bad name!']) {
      const req = createMockRequest('POST', '/api/v1/nodes/identify', {
        body: validBody({ name }),
      });

      const res = await POST(req, {} as never);
      const data = await res.json();

      expect(res.status).toBe(400);
      expect(data.success).toBe(false);
      expect(data.error).toBe('Validation failed');
    }
  });

  it('parses a smart node name into client metadata on registration', async () => {
    const nodeId = '770e8400-e29b-41d4-a716-446655440000';
    const smartName = 'geth-v2.6.8-fullnode-65-21-27-213-mainnet';
    const calls = await runTransaction([
      { rows: [] }, // SELECT by fingerprint → none
      { rows: [] }, // SELECT name collision → none
      { rows: [{ id: nodeId, name: smartName, created_at: new Date() }] }, // INSERT node
      { rows: [] }, // INSERT api_keys
      { rows: [] }, // UPDATE agent_key
    ]);

    const req = createMockRequest('POST', '/api/v1/nodes/identify', {
      body: validBody({ name: smartName }),
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(201);
    expect(data.data.isNew).toBe(true);
    // INSERT params: (name, host, role, fingerprint, coinbase, client_type, client_version, ...)
    const insert = calls.find((c) => c.sql.includes('INSERT INTO skynet.nodes'));
    expect(insert?.params[0]).toBe(smartName);
    expect(insert?.params[5]).toBe('geth'); // client type from smart name
    expect(insert?.params[6]).toBe('v2.6.8'); // version from smart name
  });

  it('rejects registration when the fingerprint host is a private/reserved IP (SSRF guard)', async () => {
    await runTransaction([
      { rows: [] }, // SELECT by fingerprint → none
    ]);

    const req = createMockRequest('POST', '/api/v1/nodes/identify', {
      body: validBody({ fingerprint: '0xabc123@10.0.0.5:geth:mainnet' }),
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(400);
    expect(data.success).toBe(false);
    expect(data.error).toMatch(/Invalid host/i);
  });
});
