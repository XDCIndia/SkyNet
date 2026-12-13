import { NextRequest, NextResponse } from 'next/server';
import {
  authenticateRequest,
  unauthorizedResponse, authFailureResponse,
  forbiddenResponse,
  hasPermission,
} from '@/lib/auth';
import { continueUpgradePlan, UpgradeNotAgentExecutableError } from '@/lib/upgrade-planner';

export const dynamic = 'force-dynamic';

/**
 * POST /api/upgrades/[id]/continue
 * Continue a canary or rolling upgrade by unlocking the next batch.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    if (!hasPermission(auth, 'admin')) {
      return forbiddenResponse('Admin permission required');
    }

    const { id: planIdStr } = await params;
    const planId = parseInt(planIdStr, 10);
    if (isNaN(planId)) {
      return NextResponse.json({ error: 'Invalid plan ID' }, { status: 400 });
    }

    const result = await continueUpgradePlan(planId, auth.nodeId || 'master-key');
    return NextResponse.json(result);
  } catch (error: any) {
    console.error('Error continuing upgrade plan:', error);
    if (error instanceof UpgradeNotAgentExecutableError) {
      // 501, not 400/409: the request is well-formed and the plan's state is
      // fine — the gap is that no fleet agent implements the command, a
      // server-side capability that doesn't exist yet (#845).
      return NextResponse.json(
        { error: 'Upgrade cannot be scheduled', detail: error.message },
        { status: 501 }
      );
    }
    const status = error.message?.includes('not found') ? 404 :
                   error.message?.includes('cannot continue') ? 409 : 500;
    return NextResponse.json(
      { error: 'Failed to continue upgrade plan', detail: error.message },
      { status }
    );
  }
}
