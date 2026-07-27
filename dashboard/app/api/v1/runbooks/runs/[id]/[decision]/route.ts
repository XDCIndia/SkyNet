import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, hasPermission } from '@/lib/auth';
import { approveRun, rejectRun } from '@/services/runbook-engine';

export const dynamic = 'force-dynamic';

async function decide(
  req: NextRequest,
  runId: string,
  action: 'approve' | 'reject'
): Promise<NextResponse> {
  const auth = await authenticateRequest(req);
  if (!auth.valid || !hasPermission(auth, '*')) {
    return NextResponse.json(
      { success: false, error: 'Operator API key required.' },
      { status: 401 }
    );
  }

  const body = await req.json().catch(() => ({}));
  // approved_by is VARCHAR(100): validate instead of 500ing on overflow
  const by = typeof body.by === 'string' && body.by.trim() ? body.by.trim().slice(0, 100) : 'operator';

  const result = action === 'approve' ? await approveRun(runId, by) : await rejectRun(runId, by);
  if (!result.ok) {
    return NextResponse.json({ success: false, error: result.error }, { status: 409 });
  }

  return NextResponse.json({ success: true, data: { runId, action, by } });
}

/**
 * POST /api/v1/runbooks/runs/[id]/approve|reject
 * The human-approval gate for destructive runbook steps (#751).
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string; decision: string }> }
) {
  try {
    const { id, decision } = await params;
    if (decision !== 'approve' && decision !== 'reject') {
      return NextResponse.json(
        { success: false, error: 'Decision must be approve or reject.' },
        { status: 400 }
      );
    }
    return await decide(req, id, decision);
  } catch (error) {
    console.error('Runbook decision error:', (error as Error).message);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}
