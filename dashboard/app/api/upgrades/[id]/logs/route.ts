import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest } from '@/lib/auth';

export const dynamic = 'force-dynamic';

/**
 * GET /api/upgrades/[id]/logs
 * Returns command execution logs for an upgrade plan.
 * Each log entry is a command_queue row linked to the plan.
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

    const result = await query(
      `SELECT
         cq.id,
         cq.node_id,
         n.name AS node_name,
         cq.command,
         cq.params,
         cq.status,
         cq.result,
         cq.error_message,
         cq.created_at,
         cq.sent_at,
         cq.completed_at,
         cq.acknowledged_at,
         cq.acknowledged_by,
         cq.source
       FROM skynet.command_queue cq
       JOIN skynet.nodes n ON n.id = cq.node_id
       WHERE cq.upgrade_plan_id = $1
       ORDER BY cq.created_at ASC`,
      [planId]
    );

    const logs = result.rows.map((row) => ({
      id: row.id,
      nodeId: row.node_id,
      nodeName: row.node_name,
      command: row.command,
      params: row.params,
      status: row.status,
      result: row.result,
      errorMessage: row.error_message,
      createdAt: row.created_at,
      sentAt: row.sent_at,
      completedAt: row.completed_at,
      acknowledgedAt: row.acknowledged_at,
      acknowledgedBy: row.acknowledged_by,
      source: row.source,
    }));

    return NextResponse.json({
      planId,
      logs,
      total: logs.length,
    });
  } catch (error: any) {
    console.error('Error fetching upgrade logs:', error);
    return NextResponse.json(
      { error: 'Failed to fetch upgrade logs', detail: error.message },
      { status: 500 }
    );
  }
}
