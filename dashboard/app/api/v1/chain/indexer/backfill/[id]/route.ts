/**
 * DELETE /api/v1/chain/indexer/backfill/[id] — cancel a queued/running
 * backfill job (Issue #1143). Requires the admin permission.
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import { cancelBackfill } from '@/lib/indexer-backfill';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

type RouteContext = { params: Promise<{ id: string }> };

export async function DELETE(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const id = Number((await context.params).id);
  if (!Number.isInteger(id) || id <= 0) {
    return NextResponse.json({ success: false, error: 'Invalid job id' }, { status: 400 });
  }
  try {
    const job = await cancelBackfill(id);
    if (!job) {
      return NextResponse.json(
        { success: false, error: 'Job not found or already finished' },
        { status: 404 }
      );
    }
    return NextResponse.json({ success: true, data: { job } });
  } catch (err) {
    logger.error('[IndexerBackfill] cancel failed', err instanceof Error ? err : new Error(String(err)));
    return NextResponse.json({ success: false, error: 'Failed to cancel backfill job' }, { status: 500 });
  }
}
