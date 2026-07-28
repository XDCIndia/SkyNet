import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest, notFoundResponse } from '@/lib/auth';
import { computeDivergenceState } from '@/lib/client-divergence';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/v1/nodes/[id]/divergence
 * Issue #474 — intra-node multi-client divergence: latest head per client,
 * current agree/lagging/diverged state, and event history.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    let auth: { valid: boolean; nodeId?: string; permissions?: string[]; error?: string } = { valid: true };
    if (!isDashboardReadRequest(request)) {
      auth = await authenticateRequest(request);
      if (!auth.valid) {
        return unauthorizedResponse(auth.error);
      }
    }

    const { id } = await params;
    if (!id || id === 'undefined' || !UUID_REGEX.test(id)) {
      return NextResponse.json({ error: 'invalid node id' }, { status: 400 });
    }

    if (auth.nodeId && auth.nodeId !== id) {
      return NextResponse.json(
        { error: 'API key does not have access to this node', code: 'FORBIDDEN' },
        { status: 403 }
      );
    }

    const nodeResult = await query(
      `SELECT id, name FROM skynet.nodes WHERE id = $1`,
      [id]
    );
    if (nodeResult.rows.length === 0) {
      return notFoundResponse('Node');
    }

    const headsResult = await query(
      `SELECT client_type, client_version, block_height, head_hash, hash_agrees, updated_at
       FROM skynet.node_client_heads
       WHERE node_id = $1
       ORDER BY client_type`,
      [id]
    );

    const { state, heightSpread } = computeDivergenceState(headsResult.rows);

    const eventsResult = await query(
      `SELECT id, state, detail, detected_at, resolved_at
       FROM skynet.client_divergence_events
       WHERE node_id = $1
       ORDER BY detected_at DESC
       LIMIT 50`,
      [id]
    );

    return NextResponse.json({
      nodeId: id,
      nodeName: nodeResult.rows[0].name,
      state,
      heightSpread,
      clients: headsResult.rows,
      events: eventsResult.rows,
    });
  } catch (error: any) {
    console.error('Error fetching client divergence:', error);
    return NextResponse.json(
      { error: 'Failed to fetch client divergence', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
