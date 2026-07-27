/**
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
  unauthorizedResponse,
} from '@/lib/auth';
import { getClientIP } from '@/lib/rate-limiter';
import { AUDIT_ACTIONS, assignRoleToUser, recordAuditEvent } from '@/lib/rbac';

export const dynamic = 'force-dynamic';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) return unauthorizedResponse(auth.error);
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
