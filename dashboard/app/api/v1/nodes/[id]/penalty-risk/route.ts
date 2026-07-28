import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest, notFoundResponse } from '@/lib/auth';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/v1/nodes/[id]/penalty-risk
 * Issue #471 — current penalty-risk assessment for a masternode.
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

    const riskResult = await query(
      `SELECT risk_level, miss_rate, eta_epochs, reason, updated_at
       FROM skynet.node_penalty_risk
       WHERE node_id = $1`,
      [id]
    );

    // Rolling 3-epoch stats for context
    const dutyResult = await query(
      `SELECT epoch, assigned, sealed, missed, clock_offset_ms, updated_at
       FROM skynet.node_epoch_duty
       WHERE node_id = $1
       ORDER BY epoch DESC
       LIMIT 3`,
      [id]
    );

    const risk = riskResult.rows[0] || null;

    return NextResponse.json({
      nodeId: id,
      nodeName: nodeResult.rows[0].name,
      penaltyRisk: risk ? risk.risk_level : 'none',
      missRate: risk?.miss_rate !== null && risk?.miss_rate !== undefined
        ? parseFloat(risk.miss_rate) : null,
      epochsUntilPenalty: risk?.eta_epochs !== null && risk?.eta_epochs !== undefined
        ? parseFloat(risk.eta_epochs) : null,
      reason: risk?.reason || null,
      assessedAt: risk?.updated_at || null,
      recentEpochs: dutyResult.rows,
    });
  } catch (error: any) {
    console.error('Error fetching penalty risk:', error);
    return NextResponse.json(
      { error: 'Failed to fetch penalty risk', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
