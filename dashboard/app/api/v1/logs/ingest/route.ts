/**
 * Log Shipping Ingest — Issue #700
 *
 * POST /api/v1/logs/ingest — receives batched log lines from the node agent
 * (agent/logship.go) and stores them in skynet.node_logs (migration 126,
 * extended by 182) for centralized fleet-wide log search.
 *
 * Requires a valid API key. As with heartbeats (#275), a node-specific key
 * may only ship logs for its own node; master keys (permissions=['*']) are
 * unrestricted. The node must already exist (registered or heartbeated) —
 * rows reference skynet.nodes(id).
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, forbiddenResponse } from '@/lib/auth';
import { query } from '@/lib/db';
import { insertLogBatch, isMissingLogTable, logBatchSchema } from '@/lib/log-store';
import { logger } from '@/lib/logger';

export async function POST(request: NextRequest): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json(
      { success: false, error: 'Invalid JSON body', code: 'BAD_REQUEST' },
      { status: 400 }
    );
  }

  const parsed = logBatchSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, error: 'Validation failed', details: parsed.error.errors },
      { status: 400 }
    );
  }
  const batch = parsed.data;

  // Node-ownership check (same rule as the heartbeat route, #275).
  if (auth.nodeId && !auth.permissions?.includes('*') && auth.nodeId !== batch.node_id) {
    return forbiddenResponse('API key does not belong to this node');
  }

  try {
    const accepted = await insertLogBatch(query, batch);
    return NextResponse.json({ success: true, data: { accepted } });
  } catch (error: any) {
    if (isMissingLogTable(error)) {
      logger.error('[Logs] node_logs table missing — apply migrations 126+182');
      return NextResponse.json(
        { error: 'Log storage unavailable', code: 'LOG_STORAGE_UNAVAILABLE' },
        { status: 503 }
      );
    }
    // FK violation: the agent ships logs before the node was ever registered.
    if (error?.code === '23503') {
      return NextResponse.json(
        { success: false, error: 'Unknown node — register or heartbeat first', code: 'UNKNOWN_NODE' },
        { status: 400 }
      );
    }
    logger.error('[Logs] Failed to store log batch', {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Failed to store log batch', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
