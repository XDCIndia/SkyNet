import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, hasPermission, unauthorizedResponse, authFailureResponse } from '@/lib/auth';
import { listRunbooks, listRuns } from '@/services/runbook-engine';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/runbooks
 * Lists runbook playbooks and currently active runs (operator dashboard).
 * Requires an operator key: run state exposes node names, trigger types
 * and audit detail.
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateRequest(req);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  if (!hasPermission(auth, '*')) {
    return unauthorizedResponse('Operator API key required.');
  }
  try {
    const [runbooks, runs] = await Promise.all([listRunbooks(), listRuns(20)]);

    const activeRuns = runs.filter(
      (r: { status: string }) => r.status === 'running' || r.status === 'awaiting_approval'
    );

    return NextResponse.json(
      { success: true, data: { runbooks, activeRuns } },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    console.error('Runbooks list error:', (error as Error).message);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}
