import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest, requirePermission } from '@/lib/auth';
import {
  listOperators,
  operatorRegistryAvailable,
  upsertOperator,
  validateOperatorInput,
} from '@/lib/operator-attribution';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/operators
 * POST /api/v1/operators
 *
 * Operator registry (Issue #646): known node operators used for
 * operator-weighted diversity metrics.
 *
 * GET lists registered operators with their attributed node counts — a
 * public read (dashboard reads allowed, matching other v1 GETs).
 *
 * POST registers or updates an operator and requires a Bearer token
 * (authenticateRequest). The `verified` flag is only honored when the token
 * is a master API key (`permissions: ['*']`) — self-service registration
 * always lands (or stays) unverified. Re-registering with a changed contact
 * clears a previous verification.
 *
 * Degrades gracefully: when migration 160 has not been applied, GET answers
 * with `operators: [], persisted: false` and POST with a 503.
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const persisted = await operatorRegistryAvailable();
    const operators = persisted ? (await listOperators()) ?? [] : [];

    return NextResponse.json(
      {
        success: true,
        data: { operators, persisted },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' } },
    );
  } catch (error: any) {
    console.error('Error listing operators:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to list operators' },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    const denied = requirePermission(auth, 'admin');
    if (denied) return denied;

    let body: any;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { success: false, error: 'Invalid JSON body' },
        { status: 400 },
      );
    }

    const validation = validateOperatorInput(body ?? {});
    if (!validation.valid || !validation.value) {
      return NextResponse.json(
        { success: false, error: validation.error ?? 'Invalid operator input' },
        { status: 400 },
      );
    }

    // Only master keys may set verified=true.
    const allowVerify = auth.permissions?.includes('*') === true;

    const operator = await upsertOperator(validation.value, {
      verified: body.verified === true,
      allowVerify,
    });

    if (!operator) {
      return NextResponse.json(
        {
          success: false,
          error: 'Operator registry unavailable — migration 160 not applied yet',
          persisted: false,
        },
        { status: 503 },
      );
    }

    return NextResponse.json({
      success: true,
      data: { operator },
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('Error registering operator:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to register operator' },
      { status: 500 },
    );
  }
}
