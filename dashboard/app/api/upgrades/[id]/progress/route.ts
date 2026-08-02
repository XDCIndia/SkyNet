import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest } from '@/lib/auth';

export const dynamic = 'force-dynamic';

/**
 * GET /api/upgrades/[id]/progress
 * Returns per-node progress for an upgrade plan.
 * UI polls this endpoint every few seconds.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return unauthorizedResponse(auth.error);
      }
    }

    const { id: planIdStr } = await params;
    const planId = parseInt(planIdStr, 10);
    if (isNaN(planId)) {
      return NextResponse.json({ error: 'Invalid plan ID' }, { status: 400 });
    }

    const planResult = await query(
      `SELECT id, name, target_version, strategy, status, started_at, completed_at
       FROM skynet.upgrade_plans WHERE id = $1`,
      [planId]
    );

    if (planResult.rowCount === 0) {
      return NextResponse.json({ error: 'Upgrade plan not found' }, { status: 404 });
    }

    const progressResult = await query(
      `SELECT
         p.node_id,
         n.name as node_name,
         n.role as node_role,
         n.client_version as current_version,
         p.status,
         p.previous_version,
         p.target_version,
         p.started_at,
         p.completed_at,
         p.result,
         p.error_message
       FROM skynet.upgrade_plan_node_progress p
       JOIN skynet.nodes n ON n.id = p.node_id
       WHERE p.plan_id = $1
       ORDER BY p.started_at ASC NULLS LAST, n.name ASC`,
      [planId]
    );

    const nodes = progressResult.rows.map((row) => ({
      nodeId: row.node_id,
      nodeName: row.node_name,
      nodeRole: row.node_role,
      status: row.status,
      previousVersion: row.previous_version,
      targetVersion: row.target_version,
      currentVersion: row.current_version,
      startedAt: row.started_at,
      completedAt: row.completed_at,
      result: row.result,
      errorMessage: row.error_message,
    }));

    const summary = {
      pending: nodes.filter((n) => n.status === 'pending').length,
      inProgress: nodes.filter((n) => n.status === 'in_progress').length,
      completed: nodes.filter((n) => n.status === 'completed').length,
      failed: nodes.filter((n) => n.status === 'failed').length,
      skipped: nodes.filter((n) => n.status === 'skipped').length,
      total: nodes.length,
    };

    return NextResponse.json({
      plan: planResult.rows[0],
      nodes,
      summary,
    });
  } catch (error: any) {
    console.error('Error fetching upgrade progress:', error);
    return NextResponse.json(
      { error: 'Failed to fetch upgrade progress', detail: error.message },
      { status: 500 }
    );
  }
}
