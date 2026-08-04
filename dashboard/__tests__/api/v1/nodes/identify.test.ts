import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { POST } from '@/app/api/v1/nodes/identify/route';
import { createMockRequest, mockWithTransaction, mockQuery } from '@/lib/test-utils';
import { extractFingerprintIp } from '@/lib/fingerprint';
import { hashApiKey } from '@/lib/api-keys';
import * as publicHost from '@/lib/public-host';

// #1056: hostValidationError used to be called from two identical guard
// blocks in a row on the new-registration path. A rejecting call short-
// circuits (returns before the second block), so the duplication was only
// ever OBSERVABLE as an extra call when the host is actually accepted. Wrap
// it in a spy (forwarding to the real implementation, so behavior/return
// values are untouched) to assert call count without touching
// lib/public-host.ts itself.
vi.mock('@/lib/public-host', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/public-host')>();
  return {
    ...actual,
    hostValidationError: vi.fn(actual.hostValidationError),
  };
});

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
      { rows: [{ total_auto: '0', recent_from_ip: '0' }] }, // #1050 cap check → well under both caps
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
      { rows: [{ total_auto: '0', recent_from_ip: '0' }] }, // #1050 cap check → well under both caps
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
      { rows: [{ total_auto: '0', recent_from_ip: '0' }] }, // #1050 cap check → well under both caps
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

// ── #1050: bound keyless auto-registration minting ──────────────────────────
//
// The identify endpoint has no auth by design (fleet self-registration), so
// these tests exercise the two caps that bound farming instead: a per-peer-IP
// burst limit and a global ceiling on total auto-minted keys. Both are read
// from a single SELECT issued right before the INSERT (see runTransaction's
// response ordering below — one extra `{ total_auto, recent_from_ip }` row
// ahead of the INSERT response in every new-registration test above).
describe('POST /api/v1/nodes/identify — #1050 registration caps', () => {
  // This block is a SIBLING of the describe above, so it does not inherit that
  // block's `RATE_LIMIT_TRUST_PROXY_HOPS = '1'` setup. Without it, getClientIP()
  // returns 'unknown' (#1046's default is to trust no proxy header), which
  // breaks these tests two ways: the per-IP cap tag becomes
  // `node-registration-cap:unknown` rather than the peer IP, and the
  // fingerprint-recovery branch answers 403 because route.ts treats
  // `peerIp === 'unknown'` as a non-match.
  //
  // These two tests passed when #1064 was validated only because the validating
  // command was prefixed with `RATE_LIMIT_TRUST_PROXY_HOPS=1` in the shell,
  // which masked the gap. Set here rather than at file scope so each block
  // stays explicit about the environment it needs.
  const ORIGINAL_TRUST_PROXY_HOPS = process.env.RATE_LIMIT_TRUST_PROXY_HOPS;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.RATE_LIMIT_TRUST_PROXY_HOPS = '1';
    mockQuery.mockResolvedValue({ rows: [] }); // backs raiseRegistrationCapAlert's INSERT INTO skynet.alerts
  });

  afterEach(() => {
    if (ORIGINAL_TRUST_PROXY_HOPS === undefined) {
      delete process.env.RATE_LIMIT_TRUST_PROXY_HOPS;
    } else {
      process.env.RATE_LIMIT_TRUST_PROXY_HOPS = ORIGINAL_TRUST_PROXY_HOPS;
    }
  });

  it('refuses a new registration once the per-IP burst cap is hit, and still leaves no credential minted', async () => {
    const calls = await runTransaction([
      { rows: [] }, // SELECT by fingerprint → no existing node
      { rows: [{ total_auto: '4', recent_from_ip: '20' }] }, // #1050: at the per-IP cap (20)
    ]);

    const req = createMockRequest('POST', '/api/v1/nodes/identify', {
      body: validBody(),
      headers: { 'x-forwarded-for': PUBLIC_IP },
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(429);
    expect(data.success).toBe(false);
    expect(data.code).toBe('REGISTRATION_CAPPED');
    // No INSERT INTO skynet.nodes / skynet.api_keys happened — capped before minting.
    expect(calls.some((c) => c.sql.includes('INSERT INTO skynet.nodes'))).toBe(false);
    expect(calls.some((c) => c.sql.includes('INSERT INTO skynet.api_keys'))).toBe(false);
    // No plaintext key leaked in the response.
    expect(JSON.stringify(data)).not.toMatch(/xdc_[0-9a-f]{64}/);
  });

  it('fires an operator alert (fingerprint-deduped) when the per-IP cap trips', async () => {
    await runTransaction([
      { rows: [] },
      { rows: [{ total_auto: '4', recent_from_ip: '25' }] }, // over the cap
    ]);

    const req = createMockRequest('POST', '/api/v1/nodes/identify', {
      body: validBody(),
      headers: { 'x-forwarded-for': PUBLIC_IP },
    });

    await POST(req, {} as never);

    const alertCall = mockQuery.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.alerts')
    );
    expect(alertCall).toBeDefined();
    const [sql, params] = alertCall as [string, unknown[]];
    expect(sql).toMatch(/ON CONFLICT \(fingerprint\)/);
    expect(params).toContain(`node-registration-cap:${PUBLIC_IP}`);
    expect(params).toContain('warning');
  });

  it('refuses a new registration once the global auto-registered ceiling is hit', async () => {
    await runTransaction([
      { rows: [] }, // SELECT by fingerprint → no existing node
      { rows: [{ total_auto: '500', recent_from_ip: '1' }] }, // #1050: at the global ceiling (500)
    ]);

    const req = createMockRequest('POST', '/api/v1/nodes/identify', {
      body: validBody(),
      headers: { 'x-forwarded-for': PUBLIC_IP },
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(429);
    expect(data.code).toBe('REGISTRATION_CAPPED');

    const alertCall = mockQuery.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.alerts')
    );
    const [, params] = alertCall as [string, unknown[]];
    expect(params).toContain('node-registration-cap:global');
    expect(params).toContain('critical');
  });

  it('allows a legitimate registration comfortably under the per-IP cap (does not over-block onboarding)', async () => {
    const nodeId = '990e8400-e29b-41d4-a716-446655440000';
    await runTransaction([
      { rows: [] }, // SELECT by fingerprint → no existing node
      { rows: [{ total_auto: '4', recent_from_ip: '5' }] }, // well under the cap of 20
      { rows: [{ id: nodeId, name: 'xdc-geth-abc', created_at: new Date() }] }, // INSERT node
      { rows: [] }, // INSERT api_keys
      { rows: [] }, // UPDATE agent_key
    ]);

    const req = createMockRequest('POST', '/api/v1/nodes/identify', {
      body: validBody(),
      headers: { 'x-forwarded-for': PUBLIC_IP },
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(201);
    expect(data.success).toBe(true);
    expect(data.data.isNew).toBe(true);
    expect(data.data.apiKey).toMatch(/^xdc_[0-9a-f]{64}$/);
  });

  it('the existing fingerprint recovery path is unaffected by the registration caps (no cap-check query on the recovery branch)', async () => {
    const nodeId = '660e8400-e29b-41d4-a716-446655440000';
    const calls = await runTransaction([
      {
        rows: [{
          id: nodeId,
          name: 'recovered-node',
          agent_key: 'xdc_existingkey',
          fingerprint: FINGERPRINT,
        }],
      }, // SELECT by fingerprint → existing node (recovery path)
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
    expect(data.data.apiKey).toBe('xdc_existingkey');
    // Recovery never queries the cap-check SQL — only 3 client.query calls total.
    expect(calls.length).toBe(3);
    expect(calls.some((c) => c.sql.includes('total_auto'))).toBe(false);
  });
});

// ── #1068: peer IP cannot be evaluated (RATE_LIMIT_TRUST_PROXY_HOPS unset) ──
//
// This is a THIRD sibling describe block, alongside the two above — it
// deliberately does NOT set RATE_LIMIT_TRUST_PROXY_HOPS, unlike both other
// blocks. Before #1068, getClientIP() returning 'unknown' in this situation
// was treated identically to "the peer IP did not match the fingerprint" —
// every recovery attempt got a 403 'Identity verification failed', with no
// way for an operator to tell "this is a real mismatch" apart from "this
// environment forgot to set the env var". That is exactly the bug: a
// restarted node behind a mis-configured/unconfigured proxy could NEVER
// recover, indistinguishable from an attack.
//
// The fix separates the two: getClientIP() now returns the distinct
// UNTRUSTED_CLIENT_IP sentinel when hops aren't configured, and the route
// treats that as "cannot evaluate this check" (503,
// IP_VERIFICATION_UNAVAILABLE) rather than "evaluated and it didn't match"
// (403, rejected). Recovery still does not succeed either way — the #534
// IP-binding invariant cannot be verified without a trustworthy peer IP —
// but the caller and the logs get an honest, distinct reason.
describe('POST /api/v1/nodes/identify — #1068 peer IP cannot be evaluated', () => {
  const ORIGINAL_TRUST_PROXY_HOPS = process.env.RATE_LIMIT_TRUST_PROXY_HOPS;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.RATE_LIMIT_TRUST_PROXY_HOPS;
  });

  afterEach(() => {
    if (ORIGINAL_TRUST_PROXY_HOPS === undefined) {
      delete process.env.RATE_LIMIT_TRUST_PROXY_HOPS;
    } else {
      process.env.RATE_LIMIT_TRUST_PROXY_HOPS = ORIGINAL_TRUST_PROXY_HOPS;
    }
  });

  it('responds 503 IP_VERIFICATION_UNAVAILABLE for an existing node, NOT 403 "Identity verification failed"', async () => {
    const calls = await runTransaction([
      {
        rows: [{
          id: '660e8400-e29b-41d4-a716-446655440000',
          name: 'some-node',
          agent_key: 'xdc_somekey',
          fingerprint: FINGERPRINT,
        }],
      }, // SELECT by fingerprint → existing node
    ]);

    const req = createMockRequest('POST', '/api/v1/nodes/identify', {
      body: validBody(),
      // Even the correct peer IP is irrelevant here — with no trusted proxy
      // hop configured, getClientIP() never reads this header at all.
      headers: { 'x-forwarded-for': PUBLIC_IP },
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(503);
    expect(data.success).toBe(false);
    expect(data.code).toBe('IP_VERIFICATION_UNAVAILABLE');
    // Distinct from the genuine-mismatch rejection path (#534) — must not be
    // conflated with, or reuse, that message.
    expect(data.error).not.toBe('Identity verification failed');
    expect(res.status).not.toBe(403);
    // No credential minted or leaked; the transaction never got past the
    // fingerprint lookup.
    expect(JSON.stringify(data)).not.toContain('xdc_somekey');
    expect(calls.length).toBe(1);
  });

  it('never returns 200 (does not fail open) for an existing node when the peer IP cannot be evaluated', async () => {
    await runTransaction([
      {
        rows: [{
          id: '660e8400-e29b-41d4-a716-446655440000',
          name: 'some-node',
          agent_key: 'xdc_somekey',
          fingerprint: FINGERPRINT,
        }],
      },
    ]);

    const req = createMockRequest('POST', '/api/v1/nodes/identify', {
      body: validBody(),
      headers: { 'x-forwarded-for': PUBLIC_IP },
    });

    const res = await POST(req, {} as never);
    expect(res.status).not.toBe(200);
  });
});

// ── #1051: error-path info disclosure ────────────────────────────────────
//
// The unhandled-exception path returned `error.message` verbatim in the
// 500 response — any detail an internal error happens to carry (driver
// errors, query fragments) was disclosed to the caller. The fix logs the
// full error server-side only and always returns a fixed, generic message.
describe('POST /api/v1/nodes/identify — #1051 error-path info disclosure', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not leak the internal exception message in the 500 response body', async () => {
    const sensitiveDetail = 'relation "skynet.super_secret_internal_table" does not exist — connection string postgres://internal-user:hunter2@10.0.0.9/skynet';
    mockWithTransaction.mockImplementation(() => {
      throw new Error(sensitiveDetail);
    });

    const req = createMockRequest('POST', '/api/v1/nodes/identify', {
      body: validBody(),
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(500);
    expect(data.success).toBe(false);
    expect(data.error).toBe('Identity verification failed');
    expect(JSON.stringify(data)).not.toContain(sensitiveDetail);
    expect(JSON.stringify(data)).not.toContain('hunter2');
  });
});

// ── #1056: duplicated SSRF host-validation guard ─────────────────────────
//
// hostValidationError(hostIp) used to be called from two back-to-back,
// identical guard blocks. A rejection short-circuits on the first call (so
// the rejected-host test above can't distinguish the two versions), but a
// successful registration runs every guard unconditionally — that's where
// the duplication was actually observable, and where the two copies could
// silently drift apart over time.
describe('POST /api/v1/nodes/identify — #1056 duplicated host-validation guard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('calls hostValidationError exactly once per new registration, not twice', async () => {
    const nodeId = 'aa0e8400-e29b-41d4-a716-446655440000';
    await runTransaction([
      { rows: [] }, // SELECT by fingerprint → no existing node
      { rows: [{ total_auto: '0', recent_from_ip: '0' }] }, // #1050 cap check
      { rows: [{ id: nodeId, name: 'xdc-geth-abc', created_at: new Date() }] }, // INSERT node
      { rows: [] }, // INSERT api_keys
      { rows: [] }, // UPDATE agent_key
    ]);

    const req = createMockRequest('POST', '/api/v1/nodes/identify', {
      body: validBody(),
    });

    const res = await POST(req, {} as never);
    expect(res.status).toBe(201);

    const spy = publicHost.hostValidationError as unknown as ReturnType<typeof vi.fn>;
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(PUBLIC_IP);
  });
});
