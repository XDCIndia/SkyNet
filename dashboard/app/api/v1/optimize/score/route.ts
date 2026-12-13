/**
 * POST /api/v2/optimize/score
 * Record an optimization score for a node.
 *
 * #535: master-key only — this writes leaderboard standings for ANY nodeId
 * and was previously anonymous (leaderboard poisoning).
 */
import { NextRequest, NextResponse } from 'next/server';
import { recordScore } from '@/services/optimization-engine';
import { authenticateRequest, hasPermission, unauthorizedResponse, authFailureResponse, forbiddenResponse } from '@/lib/auth';

export async function POST(req: NextRequest) {
  const auth = await authenticateRequest(req);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  if (!hasPermission(auth, '*')) {
    return forbiddenResponse('master key required');
  }

  try {
    const body = await req.json();
    const { nodeId, configHash, syncSpeed, peerHealth, resourceUse, composite, metadata } = body;
    if (!nodeId || composite === undefined) {
      return NextResponse.json({ error: 'nodeId and composite required' }, { status: 400 });
    }
    const result = await recordScore({ nodeId, configHash, syncSpeed, peerHealth, resourceUse, composite, metadata });
    return NextResponse.json({ ok: true, ...result });
  } catch (e: any) {
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}
