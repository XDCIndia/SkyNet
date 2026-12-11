/**
 * Chain indexer historical backfill — Issue #1143
 *
 * GET  /api/v1/chain/indexer/backfill — list backfill jobs (newest first).
 * POST /api/v1/chain/indexer/backfill — queue a job { chainId, fromBlock, toBlock }.
 *                                       Requires the admin permission.
 *
 * Jobs are advanced one slice per tick by the JOB_INDEXER_BACKFILL_ENABLED job.
 */

import { NextRequest, NextResponse } from 'next/server';
import {
  authenticateRequest,
  unauthorizedResponse, authFailureResponse,
  isDashboardReadRequest,
  requirePermission,
} from '@/lib/auth';
import { createBackfill, listBackfills } from '@/lib/indexer-backfill';
import { isMissingTable } from '@/lib/chain-indexer';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest): Promise<NextResponse> {
  if (!isDashboardReadRequest(request)) {
    const auth = await authenticateRequest(request);
    if (!auth.valid) return authFailureResponse(auth);
  }
  try {
    const jobs = await listBackfills();
    return NextResponse.json({ success: true, data: { storageReady: true, jobs } });
  } catch (err) {
    if (isMissingTable(err)) {
      return NextResponse.json({ success: true, data: { storageReady: false, jobs: [] } });
    }
    logger.error('[IndexerBackfill] list failed', err instanceof Error ? err : new Error(String(err)));
    return NextResponse.json({ success: false, error: 'Failed to list backfill jobs' }, { status: 500 });
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) return authFailureResponse(auth);
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Invalid JSON body' }, { status: 400 });
  }

  try {
    const { job, error } = await createBackfill(
      {
        chainId: Number(body.chainId),
        fromBlock: Number(body.fromBlock),
        toBlock: Number(body.toBlock),
      },
      auth.rbacIdentity?.email ?? auth.nodeId ?? 'api-key'
    );
    if (error) return NextResponse.json({ success: false, error }, { status: 400 });
    return NextResponse.json({ success: true, data: { job } }, { status: 201 });
  } catch (err) {
    if (isMissingTable(err)) {
      return NextResponse.json(
        { success: false, error: 'Backfill storage not initialised (apply migration 255)' },
        { status: 503 }
      );
    }
    logger.error('[IndexerBackfill] create failed', err instanceof Error ? err : new Error(String(err)));
    return NextResponse.json({ success: false, error: 'Failed to create backfill job' }, { status: 500 });
  }
}
