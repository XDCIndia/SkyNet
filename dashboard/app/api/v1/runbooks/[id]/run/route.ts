import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, hasPermission } from '@/lib/auth';
import { startManualRun } from '@/services/runbook-engine';

export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/runbooks/[id]/run
 * #751 — start a run for a proposed playbook against a node (agent- or
 * operator-initiated, as opposed to alert-triggered). Destructive steps
 * still pause for human approval. Body: { nodeId: string, by?: string }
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
    if (typeof body.nodeId !== 'string' || !body.nodeId.trim()) {
      return NextResponse.json(
        { success: false, error: 'nodeId is required.' },
        { status: 400 }
      );
    }
    const by = typeof body.by === 'string' && body.by.trim() ? body.by.trim().slice(0, 100) : 'operator';

    const result = await startManualRun(id, body.nodeId.trim(), by);
    if (!result.ok) {
      return NextResponse.json({ success: false, error: result.error }, { status: 409 });
    }

    return NextResponse.json({ success: true, data: { runId: result.runId, runbookId: id, by } });
  } catch (error) {
    console.error('Runbook manual run error:', (error as Error).message);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}
