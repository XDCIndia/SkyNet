import { NextRequest, NextResponse } from 'next/server';
import { getSharedQueryByToken, runQueryDefinition } from '@/lib/query-builder';

/**
 * GET /api/v1/shared-queries/[token] — public read-only results of a shared
 * saved view (issue #632).
 *
 * NO auth: the 192-bit token IS the capability (same scheme as /share/<token>,
 * issue #500). Only the compiled, allowlisted plan runs — never raw SQL —
 * and only result rows plus the view's name/description are exposed, not the
 * creator's identity. Malformed and unknown tokens both return 404 so token
 * validity is not observable. Revoke by clearing the token
 * (PATCH /api/v1/queries/<id> { shared: false }) or deleting the view.
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  const { token } = await params;

  try {
    const savedQuery = await getSharedQueryByToken(token);
    if (!savedQuery) {
      return NextResponse.json(
        { error: 'Shared query not found', code: 'NOT_FOUND' },
        { status: 404 }
      );
    }

    const result = await runQueryDefinition(savedQuery.definition);
    return NextResponse.json({
      success: true,
      data: {
        name: savedQuery.name,
        description: savedQuery.description,
        columns: result.columns,
        rows: result.rows,
        rowCount: result.rows.length,
      },
    });
  } catch (error) {
    console.error('Error running shared query:', error);
    return NextResponse.json(
      { error: 'Failed to run shared query', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
