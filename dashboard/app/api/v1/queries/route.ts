import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse } from '@/lib/auth';
import {
  createSavedQuery,
  listSavedQueries,
  validateQueryDefinition,
  type QueryDefinition,
} from '@/lib/query-builder';

/**
 * GET /api/v1/queries — list saved query-builder views (issue #632).
 *
 * Authenticated (any valid API key). Most recently updated first.
 */
export async function GET(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  try {
    const items = await listSavedQueries();
    return NextResponse.json({ success: true, data: items });
  } catch (error) {
    console.error('Error listing saved queries:', error);
    return NextResponse.json(
      { error: 'Failed to list saved queries', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/v1/queries — create a saved query-builder view (issue #632).
 *
 * Authenticated (any valid API key). Body:
 *   {
 *     name: string,                 // required, ≤ 120 chars, unique (case-insensitive)
 *     description?: string,         // ≤ 500 chars
 *     definition: QueryDefinition,  // dataset + dimensions/measures/filters/…
 *     shared?: boolean              // mint a public share token
 *   }
 * The definition is a structured plan, never raw SQL; it is validated
 * against the dataset allowlist before being stored.
 */
export async function POST(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: 'Invalid JSON body', code: 'BAD_REQUEST' },
      { status: 400 }
    );
  }

  if (typeof body.name !== 'string' || body.name.trim().length === 0 || body.name.length > 120) {
    return NextResponse.json(
      { error: 'name must be a non-empty string of at most 120 characters', code: 'BAD_REQUEST' },
      { status: 400 }
    );
  }

  let description: string | null = null;
  if (body.description !== undefined && body.description !== null) {
    if (typeof body.description !== 'string' || body.description.length > 500) {
      return NextResponse.json(
        { error: 'description must be a string of at most 500 characters', code: 'BAD_REQUEST' },
        { status: 400 }
      );
    }
    description = body.description.trim() || null;
  }

  if (body.shared !== undefined && typeof body.shared !== 'boolean') {
    return NextResponse.json(
      { error: 'shared must be a boolean', code: 'BAD_REQUEST' },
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
    const result = await createSavedQuery({
      name: body.name.trim(),
      description,
      definition: body.definition as QueryDefinition,
      createdBy: auth.nodeId ?? 'api-key',
      shared: body.shared === true,
    });
    if (!result.ok) {
      return NextResponse.json(
        { error: 'A saved query with this name already exists', code: 'CONFLICT' },
        { status: 409 }
      );
    }
    const { savedQuery } = result;
    return NextResponse.json(
      {
        success: true,
        data: {
          ...savedQuery,
          sharePath: savedQuery.shareToken
            ? `/api/v1/shared-queries/${savedQuery.shareToken}`
            : null,
        },
      },
      { status: 201 }
    );
  } catch (error) {
    console.error('Error creating saved query:', error);
    return NextResponse.json(
      { error: 'Failed to create saved query', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
