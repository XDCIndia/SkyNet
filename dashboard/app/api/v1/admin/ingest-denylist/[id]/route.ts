/** DELETE /api/v1/admin/ingest-denylist/[id] — remove an entry (#1141). */
import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, requirePermission, unauthorizedResponse, authFailureResponse } from '@/lib/auth';
import { resetDenylistCache } from '@/lib/ingest/denylist';
import { auditLog, extractRequestMeta } from '@/services/audit-log';

export const dynamic = 'force-dynamic';

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const id = Number.parseInt((await params).id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ success: false, error: 'Invalid id' }, { status: 400 });
  }
  const res = await query('DELETE FROM skynet.ingest_denylist WHERE id = $1 RETURNING id, kind, value', [id]);
  if (res.rows.length === 0) {
    return NextResponse.json({ success: false, error: 'Not found' }, { status: 404 });
  }
  resetDenylistCache();
  await auditLog({
    actor: extractRequestMeta(request).actor,
    action: 'ingest_denylist.delete',
    targetType: 'ingest_denylist',
    targetId: String(id),
    metadata: { kind: res.rows[0].kind, value: res.rows[0].value },
  });
  return NextResponse.json({ success: true });
}
