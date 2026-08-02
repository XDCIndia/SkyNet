import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest } from '@/lib/auth';

export const dynamic = 'force-dynamic';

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
      `SELECT id, plan_id, action, actor, details, created_at
       FROM skynet.upgrade_plan_audit_log
       WHERE plan_id = $1
       ORDER BY created_at DESC`,
      [planId]
    );

    return NextResponse.json({
      planId,
      audit: result.rows.map((row) => ({
        id: row.id,
        planId: row.plan_id,
        action: row.action,
        actor: row.actor,
        details: row.details,
        createdAt: row.created_at,
      })),
      total: result.rowCount,
    });
  } catch (error: any) {
    console.error('Error fetching upgrade audit log:', error);
    return NextResponse.json(
      { error: 'Failed to fetch audit log', detail: error.message },
      { status: 500 }
    );
  }
}
