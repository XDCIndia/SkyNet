import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, hasPermission, unauthorizedResponse, authFailureResponse } from '@/lib/auth';
import { listRuns } from '@/services/runbook-engine';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/runbooks/runs?limit=50
 * Runbook execution history with per-step audit logs.
 * Requires an operator key (full audit logs are sensitive).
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
    const limit = parseInt(req.nextUrl.searchParams.get('limit') || '50', 10);
    const runs = await listRuns(limit);

    return NextResponse.json(
      { success: true, data: { runs } },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error) {
    console.error('Runbook runs error:', (error as Error).message);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}
