/**
 * GET /api/v1/network/reorgs — chain reorg event log (Issue #1144), newest first.
 *
 * Query params: chainId, since (ISO timestamp), minDepth, limit (default 100, max 500).
 * Degrades to storageReady:false when migration 256 is not applied.
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { listReorgs } from '@/lib/reorg-events';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

function intParam(sp: URLSearchParams, key: string): number | undefined | null {
  const raw = sp.get(key);
  if (raw === null || raw === '') return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : null; // null = invalid
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  if (!isDashboardReadRequest(request)) {
    const auth = await authenticateRequest(request);
    if (!auth.valid) return authFailureResponse(auth);
  }

  const sp = request.nextUrl.searchParams;
  const chainId = intParam(sp, 'chainId');
  const minDepth = intParam(sp, 'minDepth');
  const limit = intParam(sp, 'limit');
  const sinceRaw = sp.get('since');
  const since = sinceRaw ? new Date(sinceRaw) : undefined;
  if (chainId === null || minDepth === null || limit === null || (since && isNaN(since.getTime()))) {
    return NextResponse.json({ success: false, error: 'Invalid query parameter' }, { status: 400 });
  }

  try {
    const rows = await listReorgs({ chainId, minDepth, limit, since });
    const events = (rows ?? []).map((r) => ({
      id: Number(r.id),
      chainId: Number(r.chain_id),
      detectedAt: r.detected_at,
      depth: Number(r.depth),
      forkBlock: Number(r.fork_block),
      oldHeadHash: r.old_head_hash ?? null,
      newHeadHash: r.new_head_hash ?? null,
      droppedHashes: r.dropped_hashes ?? [],
      nodeIds: r.node_ids ?? [],
      source: r.source,
    }));
    return NextResponse.json({
      success: true,
      data: { storageReady: rows !== null, count: events.length, events },
    });
  } catch (err) {
    logger.error('[ReorgEvents] list failed', err instanceof Error ? err : new Error(String(err)));
    return NextResponse.json({ success: false, error: 'Failed to list reorg events' }, { status: 500 });
  }
}
