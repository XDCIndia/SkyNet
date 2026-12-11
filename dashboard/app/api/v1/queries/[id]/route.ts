import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import {
  deleteSavedQuery,
  getSavedQuery,
  setSavedQuerySharing,
} from '@/lib/query-builder';

/**
 * GET /api/v1/queries/[id] — fetch one saved query-builder view (#632).
 * DELETE /api/v1/queries/[id] — delete it (its share link dies with it).
 * PATCH /api/v1/queries/[id] — toggle sharing: { shared: boolean }.
 *
 * All authenticated (any valid API key).
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  const { id } = await params;
  try {
    const savedQuery = await getSavedQuery(id);
    if (!savedQuery) {
      return NextResponse.json(
        { error: 'Saved query not found', code: 'NOT_FOUND' },
        { status: 404 }
      );
    }
    return NextResponse.json({
      success: true,
      data: {
        ...savedQuery,
        sharePath: savedQuery.shareToken
          ? `/api/v1/shared-queries/${savedQuery.shareToken}`
          : null,
      },
    });
  } catch (error) {
    console.error('Error fetching saved query:', error);
    return NextResponse.json(
      { error: 'Failed to fetch saved query', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const { id } = await params;

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: 'Invalid JSON body', code: 'BAD_REQUEST' },
      { status: 400 }
    );
  }

  if (typeof body.shared !== 'boolean') {
    return NextResponse.json(
      { error: 'shared must be a boolean', code: 'BAD_REQUEST' },
      { status: 400 }
    );
  }

  try {
    const savedQuery = await setSavedQuerySharing(id, body.shared);
    if (!savedQuery) {
      return NextResponse.json(
        { error: 'Saved query not found', code: 'NOT_FOUND' },
        { status: 404 }
      );
    }
    return NextResponse.json({
      success: true,
      data: {
        ...savedQuery,
        sharePath: savedQuery.shareToken
          ? `/api/v1/shared-queries/${savedQuery.shareToken}`
          : null,
      },
    });
  } catch (error) {
    console.error('Error updating saved query sharing:', error);
    return NextResponse.json(
      { error: 'Failed to update saved query', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const { id } = await params;
  try {
    const deleted = await deleteSavedQuery(id);
    if (!deleted) {
      return NextResponse.json(
        { error: 'Saved query not found', code: 'NOT_FOUND' },
        { status: 404 }
      );
    }
    return NextResponse.json({ success: true, data: { id, deleted: true } });
  } catch (error) {
    console.error('Error deleting saved query:', error);
    return NextResponse.json(
      { error: 'Failed to delete saved query', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
