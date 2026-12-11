/**
 * POST /api/v2/mesh/optimize — Issue #71
 * Suggest optimal peer sets for each fleet node.
 *
 * #535: master-key only — this runs fleet-wide DB compute per request and
 * was previously anonymous (compute amplification). Ops tooling uses a
 * master key.
 */
import { NextRequest, NextResponse } from 'next/server';
import { optimisePeerMesh } from '@/services/peer-mesh';
import { authenticateRequest, hasPermission, unauthorizedResponse, authFailureResponse, forbiddenResponse } from '@/lib/auth';

export async function POST(req: NextRequest): Promise<NextResponse> {
  const auth = await authenticateRequest(req);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  if (!hasPermission(auth, '*')) {
    return forbiddenResponse('master key required');
  }

  try {
    const suggestions = await optimisePeerMesh();
    return NextResponse.json({ suggestions });
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 });
  }
}
