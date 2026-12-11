import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, hasPermission, unauthorizedResponse, authFailureResponse } from '@/lib/auth';
import { proposePlaybooks } from '@/services/runbook-engine';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/runbooks/propose?trigger_type=sync_stall
 * #751 — candidate playbooks for an alert/investigation hypothesis, each
 * with its schema validation result. The investigation agent (or an
 * operator) picks one and starts it via POST /api/v1/runbooks/[id]/run;
 * destructive steps still gate on human approval.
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
    const triggerType = req.nextUrl.searchParams.get('trigger_type') || '';
    if (!triggerType) {
      return NextResponse.json(
        { success: false, error: 'trigger_type query parameter is required.' },
        { status: 400 }
      );
    }

    const playbooks = await proposePlaybooks(triggerType);
    return NextResponse.json(
      { success: true, data: { playbooks } },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    console.error('Runbook propose error:', (error as Error).message);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}
