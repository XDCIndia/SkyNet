/** POST /api/v1/admin/nodes/[id]/approve — body { action: 'approve' | 'reject' } (#1173). */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { query } from '@/lib/db';
import { authenticateRequest, requirePermission, unauthorizedResponse, authFailureResponse } from '@/lib/auth';
import { auditLog, extractRequestMeta } from '@/services/audit-log';

export const dynamic = 'force-dynamic';

const Body = z.object({ action: z.enum(['approve', 'reject']).default('approve') });

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const id = (await params).id;
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ success: false, error: 'Invalid node id' }, { status: 400 });
  }
  const parsed = Body.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) {
    return NextResponse.json({ success: false, error: 'Validation failed' }, { status: 400 });
  }
  const approve = parsed.data.action === 'approve';
  const res = await query(
    `UPDATE skynet.nodes SET registration_status = $2, is_active = $3, updated_at = NOW()
     WHERE id = $1 AND registration_status = 'pending' RETURNING id, name, registration_status`,
    [id, approve ? 'approved' : 'rejected', approve],
  );
  if (res.rows.length === 0) {
    return NextResponse.json({ success: false, error: 'Node not found or not pending' }, { status: 404 });
  }
  await auditLog({
    actor: extractRequestMeta(request).actor,
    action: `node.registration.${approve ? 'approve' : 'reject'}`,
    targetType: 'node',
    targetId: id,
    targetName: res.rows[0].name,
  });
  return NextResponse.json({ success: true, data: res.rows[0] });
}
