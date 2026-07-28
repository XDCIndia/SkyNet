import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest, notFoundResponse } from '@/lib/auth';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/v1/nodes/[id]/epoch-duty
 * Issue #473 — per-epoch sealing duty history (assigned/sealed/missed)
 * plus recent proven slot-miss events. Powers the epoch timeline UI.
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

    const limit = Math.min(parseInt(request.nextUrl.searchParams.get('limit') || '10', 10) || 10, 50);

    const dutyResult = await query(
      `SELECT epoch, in_set, set_index, set_size, epoch_start_block,
              assigned, sealed, missed, next_block_in, clock_offset_ms, updated_at
       FROM skynet.node_epoch_duty
       WHERE node_id = $1
       ORDER BY epoch DESC
       LIMIT $2`,
      [id, limit]
    );

    const missResult = await query(
      `SELECT epoch, miss_count, assigned, detected_at
       FROM skynet.slot_miss_events
       WHERE node_id = $1
       ORDER BY detected_at DESC
       LIMIT 50`,
      [id]
    );

    return NextResponse.json({
      nodeId: id,
      nodeName: nodeResult.rows[0].name,
      epochs: dutyResult.rows,
      missEvents: missResult.rows,
    });
  } catch (error: any) {
    console.error('Error fetching epoch duty:', error);
    return NextResponse.json(
      { error: 'Failed to fetch epoch duty', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
