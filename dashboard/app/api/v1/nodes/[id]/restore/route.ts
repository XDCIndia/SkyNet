import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequest, hasPermission, unauthorizedResponse, authFailureResponse, forbiddenResponse } from '@/lib/auth';
import { extractRequestMeta } from '@/services/audit-log';
import { restoreNode } from '@/lib/node-archive';

export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/nodes/[id]/restore (#1154)
 * Restore an archived node to the active fleet. Admin only; audited.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);
  if (!hasPermission(auth, 'admin')) return forbiddenResponse('Admin access required');

  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: 'Invalid node id' }, { status: 400 });
  }

  const meta = extractRequestMeta(request, auth);
  const node = await restoreNode(id, meta.actor, {
    ipAddress: meta.ipAddress ?? undefined,
    userAgent: meta.userAgent ?? undefined,
  });
  if (!node) {
    return NextResponse.json({ error: 'Node not found or not archived' }, { status: 404 });
  }
  return NextResponse.json({ success: true, node });
}
