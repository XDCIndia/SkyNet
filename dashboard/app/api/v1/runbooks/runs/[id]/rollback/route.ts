import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, hasPermission } from '@/lib/auth';
import { rollbackRun } from '@/services/runbook-engine';

export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/runbooks/runs/[id]/rollback
 * #751 — reverse the destructive actions a completed/failed run executed,
 * in reverse order, using each step's declarative rollback action.
 * Operator-authenticated; the operator name lands in the audit trail.
 * Body: { by?: string }
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await authenticateRequest(req);
    if (!auth.valid || !hasPermission(auth, '*')) {
      return NextResponse.json(
        { success: false, error: 'Operator API key required.' },
        { status: 401 }
      );
    }

    const { id } = await params;
    const body = await req.json().catch(() => ({}));
    // rolled_back_by is VARCHAR(100): validate instead of 500ing on overflow
    const by = typeof body.by === 'string' && body.by.trim() ? body.by.trim().slice(0, 100) : 'operator';

    const result = await rollbackRun(id, by);
    if (!result.ok) {
      return NextResponse.json({ success: false, error: result.error }, { status: 409 });
    }

    return NextResponse.json({ success: true, data: { runId: id, rolledBackBy: by } });
  } catch (error) {
    console.error('Runbook rollback error:', (error as Error).message);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}
