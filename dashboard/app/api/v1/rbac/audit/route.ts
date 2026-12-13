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
 * RBAC Admin Audit Trail — Issue #680
 *
 * GET /api/v1/rbac/audit[?org=<slug>&limit=N] → newest-first audit entries
 * for privileged actions (org/role/user/provider mutations, role
 * assignments). Master key only — the audit log is itself an admin surface.
 *
 * Query params:
 *   ?org=<slug>  — restrict to one organization.
 *   ?limit=N     — max entries returned (1-1000, default 200).
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  authenticateRequest,
  forbiddenResponse,
  hasPermission,
  notFoundResponse,
  unauthorizedResponse, authFailureResponse,
} from '@/lib/auth';
import { getAuditTrail, getOrganizationBySlug, isValidOrgSlug } from '@/lib/rbac';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) return authFailureResponse(auth);
    if (!hasPermission(auth, '*')) return forbiddenResponse('Master API key required');

    const { searchParams } = request.nextUrl;
    const limitParam = searchParams.get('limit');
    const limit = limitParam === null ? undefined : parseInt(limitParam, 10);
    if (limit !== undefined && (!Number.isFinite(limit) || limit < 1 || limit > 1000)) {
      return NextResponse.json(
        { success: false, error: 'Invalid limit filter (expected 1-1000)' },
        { status: 400 },
      );
    }

    const orgSlug = searchParams.get('org');
    let orgId: string | undefined;
    if (orgSlug !== null) {
      if (!isValidOrgSlug(orgSlug)) {
        return NextResponse.json({ success: false, error: 'Invalid org slug' }, { status: 400 });
      }
      const org = await getOrganizationBySlug(orgSlug);
      if (!org) return notFoundResponse('Organization');
      orgId = org.id;
    }

    const { rows, storageReady } = await getAuditTrail({ orgId, limit });
    return NextResponse.json({ success: true, data: { storageReady, entries: rows } });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message ?? 'Internal server error' },
      { status: 500 },
    );
  }
}
