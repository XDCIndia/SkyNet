import { NextRequest, NextResponse } from 'next/server';
import {
  authenticateRequest,
  unauthorizedResponse,
  forbiddenResponse,
  hasPermission,
} from '@/lib/auth';
import { executeUpgradePlan } from '@/lib/upgrade-planner';

export const dynamic = 'force-dynamic';

/**
 * POST /api/upgrades/[id]/execute
 * Start executing an upgrade plan.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return unauthorizedResponse(auth.error);
    }
    if (!hasPermission(auth, 'admin')) {
      return forbiddenResponse('Admin permission required');
    }

    const { id: planIdStr } = await params;
    const planId = parseInt(planIdStr, 10);
    if (isNaN(planId)) {
      return NextResponse.json({ error: 'Invalid plan ID' }, { status: 400 });
    }

    const result = await executeUpgradePlan(planId, auth.nodeId || 'master-key');
    return NextResponse.json(result);
  } catch (error: any) {
    console.error('Error executing upgrade plan:', error);
    const status = error.message?.includes('not found') ? 404 :
                   error.message?.includes('already') ? 409 : 500;
    return NextResponse.json(
      { error: 'Failed to execute upgrade plan', detail: error.message },
      { status }
    );
  }
}
