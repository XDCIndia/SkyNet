import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import crypto from 'crypto';
import {
  authenticateRequest,
  isDashboardReadRequest,
  hasPermission,
  authFailureResponse,
} from '@/lib/auth';
import { issueSessionToken, type RbacSession } from '@/lib/rbac';
import { hashApiKey } from '@/lib/api-keys';

function req(method: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(new URL('http://localhost/api/v1/test'), {
    method,
    headers: new Headers(headers),
  });
}

const ORIGINAL_ENV = { ...process.env };

describe('authenticateRequest — auth bypass removed (#161)', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('rejects requests with no Authorization header even when ENABLE_AUTH=false is set', async () => {
    process.env.ENABLE_AUTH = 'false';
    process.env.API_KEYS = 'real_key';
    const result = await authenticateRequest(req('POST'));
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/Missing Authorization header/);
  });

  it('rejects requests with a bogus token even when ENABLE_AUTH=false is set', async () => {
    process.env.ENABLE_AUTH = 'false';
    process.env.API_KEYS = 'real_key';
    const result = await authenticateRequest(
      req('POST', { authorization: 'Bearer bogus_token' })
    );
    expect(result.valid).toBe(false);
  });

  it('accepts valid bearer token', async () => {
    process.env.ENABLE_AUTH = 'false';
    process.env.API_KEYS = 'test_master_key_12345';
    const result = await authenticateRequest(
      req('POST', { authorization: 'Bearer test_master_key_12345' })
    );
    expect(result.valid).toBe(true);
  });

  it('fails closed in production when API_KEYS is missing', async () => {
    (process.env as Record<string, string>).NODE_ENV = 'production';
    process.env.API_KEYS = '';
    const result = await authenticateRequest(
      req('POST', { authorization: 'Bearer anything' })
    );
    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/not configured/i);
  });

  it('rejects requests missing the Authorization header in production', async () => {
    (process.env as Record<string, string>).NODE_ENV = 'production';
    process.env.API_KEYS = 'real_key';
    const result = await authenticateRequest(req('POST'));
    expect(result.valid).toBe(false);
  });
});

describe('authenticateRequest — insecure-auth opt-in required outside production (#1045)', () => {
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('fails closed when API_KEYS is unset and NODE_ENV is missing entirely (not just non-production)', async () => {
    delete (process.env as Record<string, string | undefined>).NODE_ENV;
    delete (process.env as Record<string, string | undefined>).API_KEYS;
    delete (process.env as Record<string, string | undefined>).ALLOW_INSECURE_AUTH;

    const result = await authenticateRequest(
      req('POST', { authorization: 'Bearer anything-at-all' })
    );

    expect(result.valid).toBe(false);
    expect(result.error).toMatch(/not configured/i);
  });

  it('fails closed when API_KEYS is unset and NODE_ENV is a typo (e.g. a staging deploy that forgot "production")', async () => {
    (process.env as Record<string, string>).NODE_ENV = 'productoin';
    delete (process.env as Record<string, string | undefined>).API_KEYS;
    delete (process.env as Record<string, string | undefined>).ALLOW_INSECURE_AUTH;

    const result = await authenticateRequest(
      req('POST', { authorization: 'Bearer anything-at-all' })
    );

    expect(result.valid).toBe(false);
  });

  it('still allows the old local-dev convenience when ALLOW_INSECURE_AUTH=true is explicitly set', async () => {
    delete (process.env as Record<string, string | undefined>).NODE_ENV;
    delete (process.env as Record<string, string | undefined>).API_KEYS;
    (process.env as Record<string, string>).ALLOW_INSECURE_AUTH = 'true';

    const result = await authenticateRequest(
      req('POST', { authorization: 'Bearer anything-at-all' })
    );

    expect(result.valid).toBe(true);
    expect(result.permissions).toEqual(['*']);
  });

  it('does not let ALLOW_INSECURE_AUTH=true override the production fail-closed path', async () => {
    (process.env as Record<string, string>).NODE_ENV = 'production';
    delete (process.env as Record<string, string | undefined>).API_KEYS;
    (process.env as Record<string, string>).ALLOW_INSECURE_AUTH = 'true';

    const result = await authenticateRequest(
      req('POST', { authorization: 'Bearer anything-at-all' })
    );

    expect(result.valid).toBe(false);
  });
});

describe('authenticateRequest — master-key comparison has no length side-channel (#1052)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...ORIGINAL_ENV };
  });

  it('hashes both sides to a fixed width before the constant-time compare, for a length-mismatched token', async () => {
    process.env.API_KEYS = 'a-fairly-long-master-key-value';
    const hashSpy = vi.spyOn(crypto, 'createHash');
    const timingSpy = vi.spyOn(crypto, 'timingSafeEqual');

    // Deliberately a very different length from the configured key — the old
    // implementation compared raw buffers and bailed out via a length check
    // BEFORE ever calling timingSafeEqual, so timingSafeEqual was never
    // reached for a mismatched length. The fixed implementation always
    // hashes first, so both crypto.createHash and crypto.timingSafeEqual run
    // regardless of whether the lengths happen to match.
    const result = await authenticateRequest(
      req('POST', { authorization: 'Bearer x' })
    );

    expect(result.valid).toBe(false);
    expect(hashSpy).toHaveBeenCalledWith('sha256');
    expect(timingSpy).toHaveBeenCalled();
    // Every timingSafeEqual call must be over equal-length (digest) buffers —
    // a SHA-256 digest is always 32 bytes — never over the raw, unequal-length
    // token/key buffers directly.
    for (const call of timingSpy.mock.calls) {
      const [a, b] = call as unknown as [Buffer, Buffer];
      expect(a.length).toBe(32);
      expect(b.length).toBe(32);
    }
  });

  it('still rejects a length-mismatched token as invalid (no false accept)', async () => {
    process.env.API_KEYS = 'a-fairly-long-master-key-value';
    const result = await authenticateRequest(
      req('POST', { authorization: 'Bearer short' })
    );
    expect(result.valid).toBe(false);
  });

  it('still accepts the exact configured master key', async () => {
    process.env.API_KEYS = 'a-fairly-long-master-key-value';
    const result = await authenticateRequest(
      req('POST', { authorization: 'Bearer a-fairly-long-master-key-value' })
    );
    expect(result.valid).toBe(true);
    expect(result.permissions).toEqual(['*']);
  });
});

describe('authenticateRequest — RBAC session wiring (#815)', () => {
  const SECRET = 'rbac-session-test-secret-32chars!!';

  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  function session(overrides: Partial<RbacSession> = {}): RbacSession {
    return {
      sub: 'user-1',
      org: 'acme',
      email: 'ops@acme.example',
      roles: [],
      permissions: [],
      ...overrides,
    };
  }

  it('grants full access for an RBAC admin-role session, mirroring a master key', async () => {
    process.env.API_KEYS = 'test_master_key_12345';
    process.env.RBAC_SESSION_SECRET = SECRET;
    const token = issueSessionToken(
      session({ roles: ['admin'], permissions: ['*'] }),
      process.env as Record<string, string>
    )!;

    const result = await authenticateRequest(
      req('POST', { authorization: `Bearer ${token}` })
    );

    expect(result.valid).toBe(true);
    expect(hasPermission(result, 'admin')).toBe(true);
    expect(hasPermission(result, 'anything-at-all')).toBe(true);
    expect(result.rbacIdentity?.email).toBe('ops@acme.example');
    expect(result.rbacIdentity?.roles).toEqual(['admin']);
  });

  it('denies a legacy admin-gated route for an RBAC operator-role session (insufficient role)', async () => {
    process.env.API_KEYS = 'test_master_key_12345';
    process.env.RBAC_SESSION_SECRET = SECRET;
    const token = issueSessionToken(
      session({
        roles: ['operator'],
        permissions: ['nodes:read', 'nodes:write', 'alerts:read', 'alerts:write', 'admin:read'],
      }),
      process.env as Record<string, string>
    )!;

    const result = await authenticateRequest(
      req('POST', { authorization: `Bearer ${token}` })
    );

    // Authenticated — a real, signed session — but the operator role's
    // permission vocabulary does not include the legacy 'admin' string any
    // existing route checks, so it is correctly denied there (#815 known
    // gap #2, documented in lib/rbac.ts).
    expect(result.valid).toBe(true);
    expect(hasPermission(result, 'admin')).toBe(false);
  });

  it('authenticates but grants nothing for an RBAC session with no assigned roles (fail-closed default)', async () => {
    process.env.API_KEYS = 'test_master_key_12345';
    process.env.RBAC_SESSION_SECRET = SECRET;
    const token = issueSessionToken(session(), process.env as Record<string, string>)!;

    const result = await authenticateRequest(
      req('POST', { authorization: `Bearer ${token}` })
    );

    expect(result.valid).toBe(true);
    expect(result.permissions).toEqual([]);
    expect(hasPermission(result, 'admin')).toBe(false);
    expect(hasPermission(result, '*')).toBe(false);
  });

  it('rejects an RBAC session token signed with the wrong secret', async () => {
    process.env.API_KEYS = 'test_master_key_12345';
    process.env.RBAC_SESSION_SECRET = SECRET;
    const token = issueSessionToken(session({ roles: ['admin'], permissions: ['*'] }), {
      RBAC_SESSION_SECRET: 'a-completely-different-secret-value',
    })!;

    const result = await authenticateRequest(
      req('POST', { authorization: `Bearer ${token}` })
    );

    // Falls through to the node-API-key DB lookup and is rejected there,
    // same as any other unrecognized bearer token.
    expect(result.valid).toBe(false);
  });

  it('still authenticates the master key when RBAC_SESSION_SECRET is configured (no regression)', async () => {
    process.env.API_KEYS = 'test_master_key_12345';
    process.env.RBAC_SESSION_SECRET = SECRET;

    const result = await authenticateRequest(
      req('POST', { authorization: 'Bearer test_master_key_12345' })
    );

    expect(result.valid).toBe(true);
    expect(result.permissions).toEqual(['*']);
    expect(result.rbacIdentity).toBeUndefined();
  });

  it('does not treat an opaque node-scoped API key as an RBAC session', async () => {
    process.env.API_KEYS = 'test_master_key_12345';
    process.env.RBAC_SESSION_SECRET = SECRET;

    // Not a JWT, not the master key — falls through to the DB api_keys
    // lookup exactly as before this change (no DB configured in this test,
    // so it resolves to invalid either way; the point is it never matches
    // the RBAC session branch).
    const result = await authenticateRequest(
      req('POST', { authorization: 'Bearer xdc_some_node_scoped_key_value' })
    );

    expect(result.rbacIdentity).toBeUndefined();
  });
});

describe('isDashboardReadRequest — no longer honors ENABLE_AUTH=false (#161)', () => {
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it('returns true for browser GETs without auth header (intended behavior)', () => {
    expect(isDashboardReadRequest(req('GET'))).toBe(true);
  });

  it('returns false for POSTs even when ENABLE_AUTH=false is set', () => {
    process.env.ENABLE_AUTH = 'false';
    expect(isDashboardReadRequest(req('POST'))).toBe(false);
  });

  it('returns false for GETs that carry an Authorization header', () => {
    expect(
      isDashboardReadRequest(req('GET', { authorization: 'Bearer x' }))
    ).toBe(false);
  });
});

describe('authenticateRequest — DB API key path verifies against key_hash, not plaintext (#975)', () => {
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    vi.resetModules();
    vi.doUnmock('@/lib/db');
  });

  /**
   * Mocks @/lib/db to model a single skynet.api_keys row using the real
   * verification query's match semantics (`key_hash = $1 OR (key_hash IS
   * NULL AND key = $2)`), so these tests exercise the actual row-state
   * transitions #975 covers instead of a canned true/false.
   */
  function mockDbRow(row: {
    key: string | null;
    key_hash: string | null;
    is_active: boolean;
    node_id: string;
    permissions: string[];
  }) {
    vi.doMock('@/lib/db', () => ({
      getPool: () => ({
        query: vi.fn(async (text: string, params: unknown[]) => {
          if (/^\s*SELECT/i.test(text)) {
            const [tokenHash, token] = params as [string, string];
            const matches =
              row.is_active &&
              (row.key_hash !== null ? row.key_hash === tokenHash : row.key === token);
            return {
              rows: matches
                ? [{ id: 1, node_id: row.node_id, permissions: row.permissions }]
                : [],
            };
          }
          return { rows: [] };
        }),
      }),
    }));
  }

  it('authenticates a hashed row when the presented token hashes to key_hash', async () => {
    process.env.API_KEYS = 'unrelated-master-key';
    mockDbRow({
      key: null,
      key_hash: hashApiKey('node-token-abc'),
      is_active: true,
      node_id: 'node-1',
      permissions: ['heartbeat'],
    });
    const { authenticateRequest: freshAuthenticateRequest } = await import('@/lib/auth');
    const result = await freshAuthenticateRequest(
      req('POST', { authorization: 'Bearer node-token-abc' })
    );
    expect(result.valid).toBe(true);
    expect(result.nodeId).toBe('node-1');
  });

  it('rejects a stale plaintext value once the row has been migrated to key_hash', async () => {
    // The exact bug #975 reports: a row whose key_hash was backfilled from a
    // DIFFERENT key than whatever plaintext copy still sits in `key`.
    // Comparing against plaintext (the pre-fix query) would wrongly accept
    // this.
    process.env.API_KEYS = 'unrelated-master-key';
    mockDbRow({
      key: 'stale-plaintext-copy',
      key_hash: hashApiKey('the-real-token'),
      is_active: true,
      node_id: 'node-1',
      permissions: ['heartbeat'],
    });
    const { authenticateRequest: freshAuthenticateRequest } = await import('@/lib/auth');
    const result = await freshAuthenticateRequest(
      req('POST', { authorization: 'Bearer stale-plaintext-copy' })
    );
    expect(result.valid).toBe(false);
  });

  it('still authenticates a not-yet-backfilled row via the time-boxed plaintext fallback', async () => {
    // Covers the migration-226 deploy-order race: a row not yet backfilled
    // (key_hash IS NULL) must keep authenticating on its plaintext key so
    // the live fleet is never locked out mid-rollout.
    process.env.API_KEYS = 'unrelated-master-key';
    mockDbRow({
      key: 'not-yet-hashed-key',
      key_hash: null,
      is_active: true,
      node_id: 'node-1',
      permissions: ['heartbeat'],
    });
    const { authenticateRequest: freshAuthenticateRequest } = await import('@/lib/auth');
    const result = await freshAuthenticateRequest(
      req('POST', { authorization: 'Bearer not-yet-hashed-key' })
    );
    expect(result.valid).toBe(true);
  });

  it('rejects an unknown node key when DB lookup succeeds but no row matches', async () => {
    process.env.API_KEYS = 'unrelated-master-key';
    mockDbRow({
      key: 'different-key',
      key_hash: hashApiKey('different-key'),
      is_active: true,
      node_id: 'node-1',
      permissions: ['heartbeat'],
    });
    const { authenticateRequest: freshAuthenticateRequest } = await import('@/lib/auth');
    const result = await freshAuthenticateRequest(
      req('POST', { authorization: 'Bearer wrong-node-key' })
    );
    expect(result.valid).toBe(false);
    expect(result.backendError).not.toBe(true);
    expect(result.error).toMatch(/Invalid API key/i);
  });

  it('returns a backend error (not invalid credentials) when node-key DB lookup fails', async () => {
    process.env.API_KEYS = 'unrelated-master-key';
    vi.doMock('@/lib/db', () => ({
      getPool: () => ({
        query: vi.fn(async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:5432'); }),
      }),
    }));
    const { authenticateRequest: freshAuthenticateRequest } = await import('@/lib/auth');
    const result = await freshAuthenticateRequest(
      req('POST', { authorization: 'Bearer some-node-key' })
    );
    expect(result.valid).toBe(false);
    expect(result.backendError).toBe(true);
    expect(result.error).toMatch(/temporarily unavailable/i);
    expect(result.error).not.toMatch(/ECONNREFUSED|127\.0\.0\.1|postgres/i);
  });
});

describe('hasPermission', () => {
  it('grants any permission when caller has wildcard', () => {
    expect(hasPermission({ valid: true, permissions: ['*'] }, 'nodes:write')).toBe(true);
  });

  it('rejects when auth result is invalid', () => {
    expect(hasPermission({ valid: false }, 'nodes:read')).toBe(false);
  });

  it('grants only listed permissions', () => {
    expect(
      hasPermission({ valid: true, permissions: ['nodes:read'] }, 'nodes:read')
    ).toBe(true);
    expect(
      hasPermission({ valid: true, permissions: ['nodes:read'] }, 'nodes:write')
    ).toBe(false);
  });
});

describe('authFailureResponse', () => {
  it('returns 503 for backend auth failures', async () => {
    const res = authFailureResponse({ valid: false, backendError: true, error: 'Authentication service temporarily unavailable' });
    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  });

  it('returns 401 for invalid credentials', async () => {
    const res = authFailureResponse({ valid: false, error: 'Invalid API key' });
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});
