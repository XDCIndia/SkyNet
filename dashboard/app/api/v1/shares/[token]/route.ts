import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import { isValidShareTokenFormat } from '@/lib/share-links';

/**
 * DELETE /api/v1/shares/[token] — revoke a public share link (issue #500).
 *
 * Authenticated (any valid API key). Revocation is a soft delete: the row
 * stays for the ops audit trail, and /share/<token> immediately renders
 * "no longer available" instead of data. Idempotent — revoking an already
 * revoked link still returns 200.
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ token: string }> }
) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const { token } = await params;
  if (!isValidShareTokenFormat(token)) {
    return NextResponse.json(
      { error: 'Invalid share token', code: 'BAD_REQUEST' },
      { status: 400 }
    );
  }

  try {
    const result = await query(
      `UPDATE skynet.share_links
       SET revoked_at = NOW()
       WHERE token = $1 AND revoked_at IS NULL
       RETURNING token, revoked_at`,
      [token],
    );

    if (result.rows.length === 0) {
      // Distinguish "never existed" from "already revoked".
      const existing = await query(
        `SELECT token FROM skynet.share_links WHERE token = $1`,
        [token],
      );
      if (existing.rows.length === 0) {
        return NextResponse.json(
          { error: 'Share link not found', code: 'NOT_FOUND' },
          { status: 404 }
        );
      }
      return NextResponse.json({ success: true, data: { token, alreadyRevoked: true } });
    }

    return NextResponse.json({
      success: true,
      data: { token: result.rows[0].token, revokedAt: result.rows[0].revoked_at },
    });
  } catch (error) {
    console.error('Error revoking share link:', error);
    return NextResponse.json(
      { error: 'Failed to revoke share link', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
