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
 * RBAC Users — Issue #680
 *
 * GET /api/v1/rbac/users[?org=<slug>] → list org members with their role
 * names.
 *
 * POST /api/v1/rbac/users → create (or idempotently update) a member
 * {org, email, displayName?}. Email is normalized to lowercase. Master key
 * only; creation is audited.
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
  createUser,
  getOrganizationBySlug,
  isValidEmail,
  isValidOrgSlug,
  listUsers,
  normalizeEmail,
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

    const { rows, storageReady } = await listUsers(orgId);
    return NextResponse.json({ success: true, data: { storageReady, users: rows } });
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
    const email = typeof body?.email === 'string' ? normalizeEmail(body.email) : '';
    const displayName = typeof body?.displayName === 'string' ? body.displayName.trim() : '';

    if (!isValidOrgSlug(orgSlug)) {
      return NextResponse.json({ success: false, error: 'Invalid org slug' }, { status: 400 });
    }
    if (!isValidEmail(email)) {
      return NextResponse.json({ success: false, error: 'Invalid email' }, { status: 400 });
    }

    const org = await getOrganizationBySlug(orgSlug);
    if (!org) return notFoundResponse('Organization');

    const user = await createUser({ orgId: org.id, email, displayName });
    await recordAuditEvent({
      orgId: org.id,
      actor: auth.nodeId ? `node:${auth.nodeId}` : 'master-key',
      action: AUDIT_ACTIONS.USER_CREATE,
      targetType: 'user',
      targetId: user.id,
      detail: { email: user.email },
      ipAddress: getClientIP(request),
    });

    return NextResponse.json({ success: true, data: user }, { status: 201 });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message ?? 'Internal server error' },
      { status: 500 },
    );
  }
}
