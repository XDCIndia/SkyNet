/**
 * Unit tests for lib/rbac.ts (#680)
 *
 * Covers the pure logic: input validators, the permission vocabulary,
 * built-in role resolution (fail closed on unknown roles), and the SSO
 * session token round-trip (issue/verify with explicit env secrets).
 * Database-backed functions are thin wrappers exercised via the API tests.
 */

import { describe, it, expect } from 'vitest';
import jwt from 'jsonwebtoken';
import {
  BUILTIN_ROLES,
  KNOWN_PERMISSIONS,
  findUnknownPermissions,
  generateSsoState,
  isKnownPermission,
  isValidEmail,
  isValidIssuerUrl,
  isValidOrgSlug,
  isValidRoleName,
  isValidSsoProtocol,
  issueSessionToken,
  normalizeEmail,
  resolvePermissions,
  roleHasPermission,
  verifySessionToken,
  type RbacSession,
} from '@/lib/rbac';

const SECRET = 'test-secret-test-secret-test-secret';
const ENV = { RBAC_SESSION_SECRET: SECRET };

const SESSION: RbacSession = {
  sub: 'user-1',
  org: 'acme',
  email: 'ops@acme.example',
  roles: ['operator'],
  permissions: ['nodes:read'],
};

describe('input validation', () => {
  it('validates org slugs strictly', () => {
    expect(isValidOrgSlug('acme')).toBe(true);
    expect(isValidOrgSlug('acme-ops-1')).toBe(true);
    expect(isValidOrgSlug('a')).toBe(true);
    expect(isValidOrgSlug('Acme')).toBe(false);
    expect(isValidOrgSlug('-acme')).toBe(false);
    expect(isValidOrgSlug('acme-')).toBe(false);
    expect(isValidOrgSlug('acme_ops')).toBe(false);
    expect(isValidOrgSlug('')).toBe(false);
    expect(isValidOrgSlug('x'.repeat(65))).toBe(false);
  });

  it('validates role names with the same rules as slugs', () => {
    expect(isValidRoleName('fleet-operator')).toBe(true);
    expect(isValidRoleName('Fleet Operator')).toBe(false);
    expect(isValidRoleName('')).toBe(false);
  });

  it('validates emails pragmatically and normalizes case', () => {
    expect(isValidEmail('ops@acme.example')).toBe(true);
    expect(isValidEmail('a+b@sub.acme.io')).toBe(true);
    expect(isValidEmail('not-an-email')).toBe(false);
    expect(isValidEmail('missing@tld')).toBe(false);
    expect(isValidEmail('has space@acme.example')).toBe(false);
    expect(normalizeEmail('  Ops@ACME.Example ')).toBe('ops@acme.example');
  });

  it('requires HTTPS issuer URLs', () => {
    expect(isValidIssuerUrl('https://idp.acme.example')).toBe(true);
    expect(isValidIssuerUrl('https://idp.acme.example/realms/x')).toBe(true);
    expect(isValidIssuerUrl('http://idp.acme.example')).toBe(false);
    expect(isValidIssuerUrl('idp.acme.example')).toBe(false);
    expect(isValidIssuerUrl('')).toBe(false);
  });

  it('restricts SSO protocols to oidc and saml', () => {
    expect(isValidSsoProtocol('oidc')).toBe(true);
    expect(isValidSsoProtocol('saml')).toBe(true);
    expect(isValidSsoProtocol('oauth2')).toBe(false);
    expect(isValidSsoProtocol('OIDC')).toBe(false);
  });
});

describe('permission vocabulary and resolution', () => {
  it('ships the three built-in roles with sane grants', () => {
    expect(BUILTIN_ROLES.map((r) => r.name)).toEqual(['admin', 'operator', 'viewer']);
    const admin = BUILTIN_ROLES.find((r) => r.name === 'admin')!;
    expect(admin.permissions).toEqual(['*']);
    // Viewer must never hold a write permission.
    const viewer = BUILTIN_ROLES.find((r) => r.name === 'viewer')!;
    expect(viewer.permissions.every((p) => p.endsWith(':read'))).toBe(true);
    // Every non-wildcard built-in grant is inside the known vocabulary.
    for (const role of BUILTIN_ROLES) {
      for (const p of role.permissions) {
        if (p !== '*') expect(isKnownPermission(p)).toBe(true);
      }
    }
  });

  it('resolvePermissions unions known roles and fails closed on unknown ones', () => {
    expect(resolvePermissions(['viewer'])).toEqual(['nodes:read', 'alerts:read']);
    expect(resolvePermissions(['admin'])).toEqual(['*']);
    expect(resolvePermissions(['does-not-exist'])).toEqual([]);
    const combined = resolvePermissions(['viewer', 'operator']);
    expect(combined).toContain('nodes:write');
    expect(combined).toContain('alerts:read');
    // Union dedupes overlapping grants.
    expect(new Set(combined).size).toBe(combined.length);
  });

  it('roleHasPermission honors the wildcard', () => {
    expect(roleHasPermission(['*'], 'rbac:manage')).toBe(true);
    expect(roleHasPermission(['nodes:read'], 'nodes:read')).toBe(true);
    expect(roleHasPermission(['nodes:read'], 'nodes:write')).toBe(false);
    expect(roleHasPermission([], 'nodes:read')).toBe(false);
  });

  it('findUnknownPermissions flags entries outside the vocabulary', () => {
    expect(findUnknownPermissions([...KNOWN_PERMISSIONS, '*'])).toEqual([]);
    expect(findUnknownPermissions(['nodes:read', 'everything'])).toEqual(['everything']);
  });
});

describe('SSO session tokens', () => {
  it('round-trips a session through issue + verify', () => {
    const token = issueSessionToken(SESSION, ENV);
    expect(token).not.toBeNull();
    const session = verifySessionToken(token!, ENV);
    expect(session).toEqual(SESSION);
  });

  it('refuses to issue without a configured secret', () => {
    expect(issueSessionToken(SESSION, {})).toBeNull();
    expect(issueSessionToken(SESSION, { RBAC_SESSION_SECRET: 'short' })).toBeNull();
  });

  it('verify fails closed on wrong secret, garbage, and missing secret', () => {
    const token = issueSessionToken(SESSION, ENV)!;
    expect(verifySessionToken(token, { RBAC_SESSION_SECRET: 'other-secret-other-secret' })).toBeNull();
    expect(verifySessionToken('not-a-jwt', ENV)).toBeNull();
    expect(verifySessionToken(token, {})).toBeNull();
    expect(verifySessionToken('', ENV)).toBeNull();
  });

  it('rejects expired sessions', () => {
    const expired = jwt.sign(
      { ...SESSION, exp: Math.floor(Date.now() / 1000) - 10 },
      SECRET,
      { algorithm: 'HS256', noTimestamp: true },
    );
    expect(verifySessionToken(expired, ENV)).toBeNull();
  });

  it('rejects tokens with an unexpected claim shape', () => {
    const bad = jwt.sign({ sub: 42, org: 'acme' }, SECRET, { algorithm: 'HS256' });
    expect(verifySessionToken(bad, ENV)).toBeNull();
    // Tokens signed with a different algorithm must never validate.
    const wrongAlg = jwt.sign(SESSION, SECRET, { algorithm: 'HS512' });
    expect(verifySessionToken(wrongAlg, ENV)).toBeNull();
  });

  it('generateSsoState returns unique 48-char hex strings', () => {
    const a = generateSsoState();
    const b = generateSsoState();
    expect(a).toMatch(/^[0-9a-f]{48}$/);
    expect(a).not.toBe(b);
  });
});
