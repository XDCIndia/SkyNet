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
 * RBAC Organizations — Issue #680
 *
 * GET /api/v1/rbac/organizations → list organizations (master key only —
 * the RBAC surface is admin-only, no dashboard read exemption).
 *
 * POST /api/v1/rbac/organizations → create an organization {slug, name};
 * built-in roles (admin/operator/viewer) are seeded automatically and the
 * creation is appended to the admin audit trail. Idempotent: re-posting an
 * existing slug updates the name.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  authenticateRequest,
  forbiddenResponse,
  hasPermission,
  unauthorizedResponse, authFailureResponse,
} from '@/lib/auth';
import { getClientIP } from '@/lib/rate-limiter';
import {
  AUDIT_ACTIONS,
  createOrganization,
  isValidOrgSlug,
  listOrganizations,
  recordAuditEvent,
} from '@/lib/rbac';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) return authFailureResponse(auth);
    if (!hasPermission(auth, '*')) return forbiddenResponse('Master API key required');

    const { rows, storageReady } = await listOrganizations();
    return NextResponse.json({ success: true, data: { storageReady, organizations: rows } });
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
    const slug = typeof body?.slug === 'string' ? body.slug.trim() : '';
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    if (!isValidOrgSlug(slug)) {
      return NextResponse.json(
        { success: false, error: 'Invalid slug (lowercase alnum/hyphen, 1-64 chars)' },
        { status: 400 },
      );
    }
    if (name.length === 0 || name.length > 200) {
      return NextResponse.json(
        { success: false, error: 'Invalid name (1-200 chars)' },
        { status: 400 },
      );
    }

    const org = await createOrganization({ slug, name });
    await recordAuditEvent({
      orgId: org.id,
      actor: auth.nodeId ? `node:${auth.nodeId}` : 'master-key',
      action: AUDIT_ACTIONS.ORGANIZATION_CREATE,
      targetType: 'organization',
      targetId: org.id,
      detail: { slug: org.slug, name: org.name },
      ipAddress: getClientIP(request),
    });

    return NextResponse.json({ success: true, data: org }, { status: 201 });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message ?? 'Internal server error' },
      { status: 500 },
    );
  }
}
