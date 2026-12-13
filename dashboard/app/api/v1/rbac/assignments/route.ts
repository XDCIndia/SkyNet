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
 * RBAC Role Assignments — Issue #680
 *
 * POST /api/v1/rbac/assignments → assign a role to a user {userId, roleId}.
 * Idempotent (re-assigning is a no-op) and audited with the assigning actor.
 * Master key only.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  authenticateRequest,
  forbiddenResponse,
  hasPermission,
  unauthorizedResponse, authFailureResponse,
} from '@/lib/auth';
import { getClientIP } from '@/lib/rate-limiter';
import { AUDIT_ACTIONS, assignRoleToUser, recordAuditEvent } from '@/lib/rbac';

export const dynamic = 'force-dynamic';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) return authFailureResponse(auth);
    if (!hasPermission(auth, '*')) return forbiddenResponse('Master API key required');

    const body = await request.json().catch(() => null);
    const userId = typeof body?.userId === 'string' ? body.userId : '';
    const roleId = typeof body?.roleId === 'string' ? body.roleId : '';
    if (!UUID_RE.test(userId) || !UUID_RE.test(roleId)) {
      return NextResponse.json(
        { success: false, error: 'userId and roleId must be UUIDs' },
        { status: 400 },
      );
    }

    const actor = auth.nodeId ? `node:${auth.nodeId}` : 'master-key';
    await assignRoleToUser({ userId, roleId, assignedBy: actor });
    await recordAuditEvent({
      actor,
      action: AUDIT_ACTIONS.USER_ASSIGN_ROLE,
      targetType: 'user',
      targetId: userId,
      detail: { roleId },
      ipAddress: getClientIP(request),
    });

    return NextResponse.json({ success: true, data: { userId, roleId } }, { status: 201 });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message ?? 'Internal server error' },
      { status: 500 },
    );
  }
}
