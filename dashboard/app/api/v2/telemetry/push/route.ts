/**
 * POST /api/v2/telemetry/push — Issue #63
 * Unified telemetry push endpoint.
 *
 * #535: authenticated — this route rewrites live node state (block height,
 * sync status, liveness) and was previously anonymous: anyone could mask
 * outages or fabricate liveness for any node by its public name. Node keys
 * (metrics permission) may only write their own node; master keys bypass.
 */

import { NextRequest, NextResponse } from 'next/server';
import { normaliseTelemetry, persistTelemetry } from '@/services/unified-telemetry';
import { authenticateRequest, hasPermission, unauthorizedResponse, forbiddenResponse } from '@/lib/auth';
import { query } from '@/lib/db';
import { logger } from '@/lib/logger';

export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await authenticateRequest(req);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  if (!hasPermission(auth, 'metrics')) {
    return forbiddenResponse('metrics permission required');
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  // Optional node ID override from header or query param
  const overrideNodeId =
    req.nextUrl.searchParams.get('nodeId') ??
    req.headers.get('x-node-id') ??
    undefined;

  try {
    const payload = normaliseTelemetry(body, overrideNodeId);

    // #535: node-ownership check — a node-specific key must only write its
    // own node's state (same pattern as api/v1/nodes/heartbeat).
    if (auth.nodeId && !auth.permissions?.includes('*')) {
      const owner = await query(
        'SELECT id FROM skynet.nodes WHERE id::text = $1 OR name = $1',
        [payload.nodeId]
      );
      if (owner.rows[0]?.id !== auth.nodeId) {
        logger.warn('[UnifiedTelemetry] Auth fail: key does not own target node', {
          keyNodeId: auth.nodeId,
          targetNode: payload.nodeId,
        });
        return forbiddenResponse('API key does not belong to this node');
      }
    }

    logger.debug('[UnifiedTelemetry] Processing push', {
      nodeId: payload.nodeId,
      clientType: payload.clientType,
      blockHeight: payload.blockHeight,
    });
    await persistTelemetry(payload);
    return NextResponse.json({
      ok: true,
      nodeId: payload.nodeId,
      clientType: payload.clientType,
      blockHeight: payload.blockHeight,
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message ?? 'Internal error' }, { status: 500 });
  }
}
