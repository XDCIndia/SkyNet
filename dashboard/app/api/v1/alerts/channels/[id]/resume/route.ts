/**
 * POST /api/v1/alerts/channels/[id]/resume (#1165)
 *
 * Clear the delivery-health state (consecutive failures, last error, pause
 * marker) of an auto-paused alert channel so delivery resumes. Admin only.
 */
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import { withErrorHandling } from '@/lib/errors';
import { resumeChannel } from '@/lib/db/queries/alert-channel-ops';

export const dynamic = 'force-dynamic';

const IdSchema = z.string().uuid();

async function postHandler(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const id = IdSchema.safeParse((await params).id);
  if (!id.success) {
    return NextResponse.json({ success: false, error: 'Invalid channel ID' }, { status: 400 });
  }

  const found = await resumeChannel(id.data);
  if (!found) {
    return NextResponse.json({ success: false, error: 'Channel not found' }, { status: 404 });
  }
  return NextResponse.json({ success: true, message: 'Channel resumed' });
}

export const POST = (request: NextRequest, context: { params: Promise<{ id: string }> }) =>
  withErrorHandling(postHandler)(request, context);
