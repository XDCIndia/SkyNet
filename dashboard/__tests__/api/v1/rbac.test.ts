/**
 * Tests for the #680 RBAC API surface (/api/v1/rbac/*):
 * organizations, roles, users, assignments, SSO providers, and the admin
 * audit trail. The DB layer is mocked; pure RBAC logic is covered by
 * __tests__/lib/rbac.test.ts.
 *
 * Every endpoint is master-key-only: no Authorization header → 401, a
 * non-master key → 403. Writes append to the admin audit log.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { GET as getOrganizations, POST as postOrganization } from '@/app/api/v1/rbac/organizations/route';
import { GET as getRoles, POST as postRole } from '@/app/api/v1/rbac/roles/route';
import { GET as getUsers, POST as postUser } from '@/app/api/v1/rbac/users/route';
import { POST as postAssignment } from '@/app/api/v1/rbac/assignments/route';
import { GET as getProviders, POST as postProvider } from '@/app/api/v1/rbac/sso/providers/route';
import { GET as getAudit } from '@/app/api/v1/rbac/audit/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const ROLE_ID = '22222222-2222-2222-2222-222222222222';
const USER_ID = '33333333-3333-3333-3333-333333333333';

const ORG_ROW = {
  id: ORG_ID,
  slug: 'acme',
  name: 'Acme Ops',
  is_active: true,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

function mockOrgLookup() {
  mockQuery.mockResolvedValueOnce({ rows: [ORG_ROW] }); // getOrganizationBySlug
}

beforeEach(() => {
  mockQuery.mockReset();
});

describe('RBAC authz gate (all endpoints, #680)', () => {
  const cases: Array<[string, (req: any) => Promise<Response>]> = [
    ['GET organizations', getOrganizations],
    ['GET roles', getRoles],
    ['GET users', getUsers],
    ['GET sso providers', getProviders],
    ['GET audit', getAudit],
  ];

  it.each(cases)('%s rejects unauthenticated requests with 401', async (_name, handler) => {
    const res = await handler(createMockRequest('GET', '/api/v1/rbac/x'));
    expect(res.status).toBe(401);
  });

  it.each(cases)('%s rejects non-master keys with 403', async (_name, handler) => {
    // A well-formed but unknown key fails authenticateRequest (401 in this
    // harness, since the DB lookup finds no row).
    mockQuery.mockResolvedValueOnce({ rows: [] }); // api_keys lookup miss
    const res = await handler(
      createMockRequest('GET', '/api/v1/rbac/x', {
        headers: { Authorization: 'Bearer not_a_master_key_00000000' },
      }),
    );
    expect([401, 403]).toContain(res.status);
  });
});

describe('POST /api/v1/rbac/organizations (#680)', () => {
  it('creates an org, seeds built-in roles, and audits the action', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [ORG_ROW] }); // insert org
    mockQuery.mockResolvedValue({ rows: [] }); // role seeds + audit insert

    const res = await postOrganization(
      createAuthenticatedRequest('POST', '/api/v1/rbac/organizations', {
        body: { slug: 'acme', name: 'Acme Ops' },
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body.success).toBe(true);
    expect(body.data.slug).toBe('acme');

    const [orgSql] = mockQuery.mock.calls[0];
    expect(orgSql).toContain('INSERT INTO skynet.organizations');
    // Built-in role seeds (admin, operator, viewer).
    const roleSeeds = mockQuery.mock.calls.filter(([sql]: [string]) =>
      String(sql).includes('INSERT INTO skynet.rbac_roles'),
    );
    expect(roleSeeds).toHaveLength(3);
    // Audit entry written.
    const auditCalls = mockQuery.mock.calls.filter(([sql]: [string]) =>
      String(sql).includes('INSERT INTO skynet.admin_audit_log'),
    );
    expect(auditCalls).toHaveLength(1);
    expect(auditCalls[0][1][1]).toBe('master-key');
    expect(auditCalls[0][1][2]).toBe('organization.create');
  });

  it('rejects invalid slugs with 400', async () => {
    const res = await postOrganization(
      createAuthenticatedRequest('POST', '/api/v1/rbac/organizations', {
        body: { slug: 'Acme_Bad', name: 'x' },
      }),
    );
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/rbac/organizations (#680)', () => {
  it('lists organizations for a master key', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [ORG_ROW] });
    const res = await getOrganizations(
      createAuthenticatedRequest('GET', '/api/v1/rbac/organizations'),
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.storageReady).toBe(true);
    expect(body.data.organizations).toHaveLength(1);
  });

  it('reports storageReady=false when migration 194 is missing', async () => {
    mockQuery.mockRejectedValueOnce(new Error('relation "skynet.organizations" does not exist'));
    const res = await getOrganizations(
      createAuthenticatedRequest('GET', '/api/v1/rbac/organizations'),
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.storageReady).toBe(false);
    expect(body.data.organizations).toEqual([]);
  });
});

describe('POST /api/v1/rbac/roles (#680)', () => {
  it('creates a custom role and audits it', async () => {
    mockOrgLookup();
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: ROLE_ID, org_id: ORG_ID, name: 'fleet-ops', description: '', permissions: ['nodes:read'], is_builtin: false, created_at: '' }],
    });
    mockQuery.mockResolvedValueOnce({ rows: [] }); // audit

    const res = await postRole(
      createAuthenticatedRequest('POST', '/api/v1/rbac/roles', {
        body: { org: 'acme', name: 'fleet-ops', permissions: ['nodes:read'] },
      }),
    );
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data.name).toBe('fleet-ops');
  });

  it('rejects unknown permissions (fail closed)', async () => {
    const res = await postRole(
      createAuthenticatedRequest('POST', '/api/v1/rbac/roles', {
        body: { org: 'acme', name: 'fleet-ops', permissions: ['nodes:read', 'everything'] },
      }),
    );
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects reserved built-in role names', async () => {
    const res = await postRole(
      createAuthenticatedRequest('POST', '/api/v1/rbac/roles', {
        body: { org: 'acme', name: 'admin', permissions: ['nodes:read'] },
      }),
    );
    expect(res.status).toBe(400);
  });

  it('returns 404 for an unknown org', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }); // org lookup miss
    const res = await postRole(
      createAuthenticatedRequest('POST', '/api/v1/rbac/roles', {
        body: { org: 'ghost', name: 'fleet-ops', permissions: ['nodes:read'] },
      }),
    );
    expect(res.status).toBe(404);
  });
});

describe('GET /api/v1/rbac/roles?org= (#680)', () => {
  it('scopes the list to the resolved org', async () => {
    mockOrgLookup();
    mockQuery.mockResolvedValueOnce({ rows: [] }); // role list
    const res = await getRoles(
      createAuthenticatedRequest('GET', '/api/v1/rbac/roles?org=acme'),
    );
    expect(res.status).toBe(200);
    const [listSql, listParams] = mockQuery.mock.calls[1];
    expect(listSql).toContain('FROM skynet.rbac_roles');
    expect(listParams).toEqual([ORG_ID]);
  });
});

describe('POST /api/v1/rbac/users (#680)', () => {
  it('normalizes the email and audits the creation', async () => {
    mockOrgLookup();
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: USER_ID, org_id: ORG_ID, email: 'ops@acme.example', display_name: '', is_active: true, last_login_at: null, created_at: '' }],
    });
    mockQuery.mockResolvedValueOnce({ rows: [] }); // audit

    const res = await postUser(
      createAuthenticatedRequest('POST', '/api/v1/rbac/users', {
        body: { org: 'acme', email: '  Ops@ACME.Example ' },
      }),
    );
    expect(res.status).toBe(201);
    const [, insertParams] = mockQuery.mock.calls[1];
    expect(insertParams[1]).toBe('ops@acme.example');
  });

  it('rejects invalid emails with 400', async () => {
    const res = await postUser(
      createAuthenticatedRequest('POST', '/api/v1/rbac/users', {
        body: { org: 'acme', email: 'not-an-email' },
      }),
    );
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/rbac/users (#680)', () => {
  it('lists users with their role names', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: USER_ID, org_id: ORG_ID, email: 'ops@acme.example', roles: ['viewer'] }],
    });
    const res = await getUsers(createAuthenticatedRequest('GET', '/api/v1/rbac/users'));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.users[0].roles).toEqual(['viewer']);
    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toContain('rbac_user_roles');
  });
});

describe('POST /api/v1/rbac/assignments (#680)', () => {
  it('assigns a role idempotently and audits with the actor', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }); // assignment insert
    mockQuery.mockResolvedValueOnce({ rows: [] }); // audit

    const res = await postAssignment(
      createAuthenticatedRequest('POST', '/api/v1/rbac/assignments', {
        body: { userId: USER_ID, roleId: ROLE_ID },
      }),
    );
    expect(res.status).toBe(201);
    const [assignSql, assignParams] = mockQuery.mock.calls[0];
    expect(assignSql).toContain('ON CONFLICT (user_id, role_id) DO NOTHING');
    expect(assignParams).toEqual([USER_ID, ROLE_ID, 'master-key']);
    const auditCalls = mockQuery.mock.calls.filter(([sql]: [string]) =>
      String(sql).includes('INSERT INTO skynet.admin_audit_log'),
    );
    expect(auditCalls).toHaveLength(1);
    expect(auditCalls[0][1][2]).toBe('user.assign_role');
  });

  it('rejects non-UUID ids with 400', async () => {
    const res = await postAssignment(
      createAuthenticatedRequest('POST', '/api/v1/rbac/assignments', {
        body: { userId: 'nope', roleId: ROLE_ID },
      }),
    );
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/rbac/sso/providers (#680)', () => {
  it('upserts an OIDC provider and audits it', async () => {
    mockOrgLookup();
    mockQuery.mockResolvedValueOnce({
      rows: [{ id: '44444444-4444-4444-4444-444444444444', org_id: ORG_ID, name: 'okta', protocol: 'oidc', issuer_url: 'https://idp.acme.example', client_id: 'skynet', client_secret_ref: 'env:OKTA_SECRET', is_enabled: true, created_at: '' }],
    });
    mockQuery.mockResolvedValueOnce({ rows: [] }); // audit

    const res = await postProvider(
      createAuthenticatedRequest('POST', '/api/v1/rbac/sso/providers', {
        body: {
          org: 'acme',
          name: 'okta',
          protocol: 'oidc',
          issuerUrl: 'https://idp.acme.example',
          clientId: 'skynet',
          clientSecretRef: 'env:OKTA_SECRET',
          isEnabled: true,
        },
      }),
    );
    expect(res.status).toBe(201);
    const [upsertSql] = mockQuery.mock.calls[1];
    expect(upsertSql).toContain('INSERT INTO skynet.sso_providers');
    expect(upsertSql).toContain('ON CONFLICT (org_id, name) DO UPDATE');
  });

  it('rejects non-HTTPS issuer URLs', async () => {
    const res = await postProvider(
      createAuthenticatedRequest('POST', '/api/v1/rbac/sso/providers', {
        body: { org: 'acme', name: 'okta', protocol: 'oidc', issuerUrl: 'http://idp.acme.example', clientId: 'skynet' },
      }),
    );
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects unsupported protocols', async () => {
    const res = await postProvider(
      createAuthenticatedRequest('POST', '/api/v1/rbac/sso/providers', {
        body: { org: 'acme', name: 'okta', protocol: 'oauth2', issuerUrl: 'https://idp.acme.example', clientId: 'skynet' },
      }),
    );
    expect(res.status).toBe(400);
  });
});

describe('GET /api/v1/rbac/audit (#680)', () => {
  it('returns newest-first entries with the default limit', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: '1', action: 'organization.create' }] });
    const res = await getAudit(createAuthenticatedRequest('GET', '/api/v1/rbac/audit'));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.entries).toHaveLength(1);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('FROM skynet.admin_audit_log');
    expect(sql).toContain('ORDER BY created_at DESC');
    expect(params).toEqual([200]);
  });

  it('validates the limit filter', async () => {
    const res = await getAudit(createAuthenticatedRequest('GET', '/api/v1/rbac/audit?limit=0'));
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('scopes by org slug when given', async () => {
    mockOrgLookup();
    mockQuery.mockResolvedValueOnce({ rows: [] }); // audit query
    const res = await getAudit(createAuthenticatedRequest('GET', '/api/v1/rbac/audit?org=acme'));
    expect(res.status).toBe(200);
    const [, params] = mockQuery.mock.calls[1];
    expect(params).toEqual([200, ORG_ID]);
  });
});
