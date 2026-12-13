/**
 * Issue #742: execute (or re-execute) a security-response drill — simulate
 * the exact relayer call via eth_call against the drill's rehearsal chain
 * (explicit fork RPC, or Apothem when unset) and persist the outcome as the
 * drill's audit record. Nothing is sent on-chain; a 'passed' result is the
 * operator's green light to take the same action live on mainnet.
 *
 * POST /api/v1/security-drills/[id]/run
 * Body: { "executed_by": "<operator handle>" } (optional).
 *
 * Issue #815: previously any authenticated caller could run a drill (no
 * hasPermission check at all). Requires 'admin', matching the other
 * privileged operator actions (node delete, peer ban/inject, upgrade
 * execution).
 */

import { NextRequest, NextResponse } from 'next/server';
import { queryOne } from '@/lib/db';
import { withErrorHandling, validateBody } from '@/lib/errors';
import { authenticateRequest, hasPermission, unauthorizedResponse, authFailureResponse, forbiddenResponse } from '@/lib/auth';
import {
  SECURITY_DRILL_COLUMNS,
  runSecurityDrill,
} from '@/lib/security-drills';
import { z } from 'zod';

const RunSchema = z.object({
  executed_by: z.string().min(1).max(120).optional(),
});

type RunContext = { params: Promise<{ id: string }> };

async function postHandler(request: NextRequest, context: RunContext) {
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
      { success: false, error: 'Numeric drill ID is required' },
      { status: 400 }
    );
  }

  // Empty body is fine (executed_by optional); validateBody requires JSON,
  // so only run it through the schema when a body was actually sent.
  let executedBy = 'operator';
  const contentLength = request.headers.get('content-length');
  if (contentLength && contentLength !== '0') {
    const validated = await validateBody(request, RunSchema);
    executedBy = validated.executed_by ?? executedBy;
  }

  const result = await runSecurityDrill(Number(id), executedBy);

  if (!result.ok && result.status === undefined) {
    // Not found / storage missing — not a rehearsal outcome.
    return NextResponse.json({ success: false, error: result.error }, { status: 404 });
  }

  const drill = await queryOne(
    `SELECT ${SECURITY_DRILL_COLUMNS} FROM skynet.security_response_drills WHERE id = $1`,
    [Number(id)]
  );

  return NextResponse.json({
    success: true,
    data: {
      drill,
      outcome: {
        status: result.status,
        passed: result.ok,
        revertReason: result.revertReason ?? null,
        gasEstimate: result.gasEstimate ?? null,
        blockNumber: result.blockNumber ?? null,
        error: result.error ?? null,
      },
    },
  });
}

const wrappedPost = withErrorHandling(postHandler);
export const POST = (request: NextRequest, context: RunContext) =>
  wrappedPost(request, context);
