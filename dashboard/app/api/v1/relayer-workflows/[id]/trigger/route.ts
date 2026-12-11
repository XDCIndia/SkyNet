/**
 * Issue #707: manually execute a relayer workflow — the same execution path
 * the alert engine takes (dry-run eth_call simulation, or live dispatch to
 * the relayer service), recorded with trigger_source 'manual'. Works on
 * disabled workflows and bypasses the cooldown so operators can rehearse a
 * workflow before enabling it.
 *
 * POST /api/v1/relayer-workflows/[id]/trigger
 *
 * Issue #815: previously any authenticated caller could force a live
 * relayer dispatch (no hasPermission check at all). Requires 'admin',
 * matching the other privileged operator actions.
 */

import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/errors';
import { authenticateRequest, hasPermission, unauthorizedResponse, authFailureResponse, forbiddenResponse } from '@/lib/auth';
import { executeRelayerWorkflow } from '@/lib/relayer-workflows';

type RouteContext = { params: Promise<{ id: string }> };

async function postHandler(request: NextRequest, context: RouteContext) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  if (!hasPermission(auth, 'admin')) {
    return forbiddenResponse('Admin access required');
  }

  const { id } = await context.params;
  if (!/^\d+$/.test(id)) {
    return NextResponse.json(
      { success: false, error: 'Numeric workflow ID is required' },
      { status: 400 }
    );
  }

  const result = await executeRelayerWorkflow(Number(id), { triggerSource: 'manual' });

  if (!result.ok && result.status === undefined) {
    // Not found / storage missing — not an execution outcome.
    return NextResponse.json({ success: false, error: result.error }, { status: 404 });
  }

  return NextResponse.json({
    success: true,
    data: {
      outcome: {
        executionId: result.executionId ?? null,
        status: result.status,
        succeeded: result.ok,
        revertReason: result.revertReason ?? null,
        txHash: result.txHash ?? null,
        error: result.error ?? null,
      },
    },
  });
}

const wrappedPost = withErrorHandling(postHandler);
export const POST = (request: NextRequest, context: RouteContext) =>
  wrappedPost(request, context);
