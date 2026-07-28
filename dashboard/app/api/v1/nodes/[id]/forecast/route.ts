import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest, notFoundResponse } from '@/lib/auth';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/v1/nodes/[id]/forecast
 * Issue #478 — stall forecast for a node: current open episode (if any)
 * plus recent prediction history with outcomes (accuracy feedback).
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

    const openResult = await query(
      `SELECT episode_id, level, stall_eta_minutes, confidence, reasons,
              health_slope_per_hour, disk_fill_gb_per_hour, peer_decay_per_hour, predicted_at
       FROM skynet.stall_predictions
       WHERE node_id = $1 AND outcome IS NULL
       ORDER BY predicted_at DESC
       LIMIT 1`,
      [id]
    );

    const historyResult = await query(
      `SELECT episode_id, level, stall_eta_minutes, confidence, reasons,
              predicted_at, stalled_at, outcome, resolved_at
       FROM skynet.stall_predictions
       WHERE node_id = $1 AND outcome IS NOT NULL
       ORDER BY predicted_at DESC
       LIMIT 20`,
      [id]
    );

    // Accuracy stats from resolved episodes
    const statsResult = await query(
      `SELECT
         COUNT(*) FILTER (WHERE outcome = 'stalled')   AS stalled,
         COUNT(*) FILTER (WHERE outcome = 'recovered') AS recovered,
         COUNT(*) FILTER (WHERE outcome = 'expired')   AS expired
       FROM skynet.stall_predictions
       WHERE node_id = $1 AND outcome IS NOT NULL`,
      [id]
    );

    const open = openResult.rows[0] ?? null;
    const stats = statsResult.rows[0];
    const total = parseInt(stats.stalled) + parseInt(stats.expired);

    return NextResponse.json({
      nodeId: id,
      nodeName: nodeResult.rows[0].name,
      forecast: open ? {
        level: open.level,
        stallEtaMinutes: open.stall_eta_minutes,
        confidence: open.confidence,
        reasons: open.reasons,
        signals: {
          healthSlopePerHour: open.health_slope_per_hour !== null ? parseFloat(open.health_slope_per_hour) : null,
          diskFillGbPerHour: open.disk_fill_gb_per_hour !== null ? parseFloat(open.disk_fill_gb_per_hour) : null,
          peerDecayPerHour: open.peer_decay_per_hour !== null ? parseFloat(open.peer_decay_per_hour) : null,
        },
        predictedAt: open.predicted_at,
      } : null,
      history: historyResult.rows,
      accuracy: {
        stalled: parseInt(stats.stalled),
        recovered: parseInt(stats.recovered),
        expired: parseInt(stats.expired),
        precision: total > 0 ? parseInt(stats.stalled) / total : null,
      },
    });
  } catch (error: any) {
    console.error('Error fetching stall forecast:', error);
    return NextResponse.json(
      { error: 'Failed to fetch stall forecast', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
