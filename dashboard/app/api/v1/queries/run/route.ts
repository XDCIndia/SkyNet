import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import {
  runQueryDefinition,
  validateQueryDefinition,
  type QueryDefinition,
} from '@/lib/query-builder';

/**
 * POST /api/v1/queries/run — execute an ad-hoc query-builder plan (#632).
 *
 * Authenticated (any valid API key). Body: { definition: QueryDefinition }.
 * The plan is validated against the dataset allowlist, compiled to
 * parameterised SQL, and executed with the caller-supplied row cap
 * (default 100, max 1000). Nothing is persisted — use POST /api/v1/queries
 * to save a plan as a shareable view.
 */
export async function POST(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: 'Invalid JSON body', code: 'BAD_REQUEST' },
      { status: 400 }
    );
  }

  const definitionErrors = validateQueryDefinition(body.definition);
  if (definitionErrors.length > 0) {
    return NextResponse.json(
      { error: 'Invalid query definition', code: 'BAD_REQUEST', details: definitionErrors },
      { status: 400 }
    );
  }

  try {
    const result = await runQueryDefinition(body.definition as QueryDefinition);
    return NextResponse.json({
      success: true,
      data: { ...result, rowCount: result.rows.length },
    });
  } catch (error) {
    console.error('Error running query definition:', error);
    return NextResponse.json(
      { error: 'Failed to run query', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
