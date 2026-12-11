/**
 * ⚠️ INERT: this endpoint manages state nobody can authenticate as (#891).
 *
 * `issueSessionToken()` in lib/rbac.ts has zero callers — there is no login
 * route and no SSO callback — so no RBAC session can ever exist, and every
 * request is authorised by the env `API_KEYS` path in lib/auth.ts instead
 * (those keys carry `permissions: ['*']`). Roles and permissions created here
 * are recorded but never enforced.
 *
 * This route IS authenticated and admin-gated, so it is not an exposure. It is
 * simply unreachable in effect. See the header of lib/rbac.ts before building
 * anything that depends on RBAC actually gating access.
 *
 * RBAC Roles — Issue #680
 *
 * GET /api/v1/rbac/roles[?org=<slug>] → list roles (built-in + custom),
 * optionally scoped to one organization.
 *
 * POST /api/v1/rbac/roles → create a custom role
 * {org, name, description?, permissions[]}. Permissions must come from the
 * KNOWN_PERMISSIONS vocabulary (lib/rbac.ts) — unknown entries are rejected
 * so a typo can never silently grant nothing. Built-in role names are
 * reserved. Master key only; creation is audited.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  authenticateRequest,
  forbiddenResponse,
  hasPermission,
  notFoundResponse,
  unauthorizedResponse, authFailureResponse,
} from '@/lib/auth';
import { getClientIP } from '@/lib/rate-limiter';
import {
  AUDIT_ACTIONS,
  BUILTIN_ROLES,
  createRole,
  findUnknownPermissions,
  getOrganizationBySlug,
  isValidOrgSlug,
  isValidRoleName,
  listRoles,
  recordAuditEvent,
} from '@/lib/rbac';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) return authFailureResponse(auth);
    if (!hasPermission(auth, '*')) return forbiddenResponse('Master API key required');

    const orgSlug = request.nextUrl.searchParams.get('org');
    let orgId: string | undefined;
    if (orgSlug !== null) {
      if (!isValidOrgSlug(orgSlug)) {
        return NextResponse.json({ success: false, error: 'Invalid org slug' }, { status: 400 });
      }
      const org = await getOrganizationBySlug(orgSlug);
      if (!org) return notFoundResponse('Organization');
      orgId = org.id;
    }

    const { rows, storageReady } = await listRoles(orgId);
    return NextResponse.json({ success: true, data: { storageReady, roles: rows } });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message ?? 'Internal server error' },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) return authFailureResponse(auth);
    if (!hasPermission(auth, '*')) return forbiddenResponse('Master API key required');

    const body = await request.json().catch(() => null);
    const orgSlug = typeof body?.org === 'string' ? body.org.trim() : '';
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const description = typeof body?.description === 'string' ? body.description : '';
    const permissions: unknown = body?.permissions;

    if (!isValidOrgSlug(orgSlug)) {
      return NextResponse.json({ success: false, error: 'Invalid org slug' }, { status: 400 });
    }
    if (!isValidRoleName(name)) {
      return NextResponse.json(
        { success: false, error: 'Invalid role name (lowercase alnum/hyphen, 1-64 chars)' },
        { status: 400 },
      );
    }
    if (BUILTIN_ROLES.some((r) => r.name === name)) {
      return NextResponse.json(
        { success: false, error: `Role name "${name}" is reserved for a built-in role` },
        { status: 400 },
      );
    }
    if (!Array.isArray(permissions) || permissions.length === 0 || permissions.some((p) => typeof p !== 'string')) {
      return NextResponse.json(
        { success: false, error: 'permissions must be a non-empty string array' },
        { status: 400 },
      );
    }
    const unknown = findUnknownPermissions(permissions as string[]);
    if (unknown.length > 0) {
      return NextResponse.json(
        { success: false, error: `Unknown permissions: ${unknown.join(', ')}` },
        { status: 400 },
      );
    }

    const org = await getOrganizationBySlug(orgSlug);
    if (!org) return notFoundResponse('Organization');

    const role = await createRole({ orgId: org.id, name, description, permissions: permissions as string[] });
    await recordAuditEvent({
      orgId: org.id,
      actor: auth.nodeId ? `node:${auth.nodeId}` : 'master-key',
      action: AUDIT_ACTIONS.ROLE_CREATE,
      targetType: 'role',
      targetId: role.id,
      detail: { name: role.name, permissions: role.permissions },
      ipAddress: getClientIP(request),
    });

    return NextResponse.json({ success: true, data: role }, { status: 201 });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message ?? 'Internal server error' },
      { status: 500 },
    );
  }
}
