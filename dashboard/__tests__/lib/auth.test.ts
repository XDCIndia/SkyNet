import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import {
  authenticateRequest,
  isDashboardReadRequest,
  hasPermission,
} from '@/lib/auth';
import { issueSessionToken, type RbacSession } from '@/lib/rbac';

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
