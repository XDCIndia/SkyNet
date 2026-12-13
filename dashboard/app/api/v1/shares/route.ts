import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse } from '@/lib/auth';
import { generateShareToken } from '@/lib/share-links';

/**
 * POST /api/v1/shares — create a public read-only share link (issue #500).
 *
 * Authenticated (any valid API key). Body:
 *   { label?: string, expiresInDays?: number }
 * Returns the opaque token and the public path (/share/<token>). The token
 * is the capability — treat the response like a credential.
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

  // Label: optional free-text caption, capped so it stays a caption.
  let label: string | null = null;
  if (body.label !== undefined && body.label !== null) {
    if (typeof body.label !== 'string' || body.label.length > 100) {
      return NextResponse.json(
        { error: 'label must be a string of at most 100 characters', code: 'BAD_REQUEST' },
        { status: 400 }
      );
    }
    label = body.label.trim() || null;
  }

  // Optional expiry; null = never expires.
  let expiresAt: Date | null = null;
  if (body.expiresInDays !== undefined && body.expiresInDays !== null) {
    const days = Number(body.expiresInDays);
    if (!Number.isFinite(days) || days < 1 || days > 365) {
      return NextResponse.json(
        { error: 'expiresInDays must be a number between 1 and 365', code: 'BAD_REQUEST' },
        { status: 400 }
      );
    }
    expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  }

  try {
    const token = generateShareToken();
    const result = await query(
      `INSERT INTO skynet.share_links (token, label, created_by, expires_at)
       VALUES ($1, $2, $3, $4)
       RETURNING token, label, created_at, expires_at`,
      [token, label, auth.nodeId ?? 'api-key', expiresAt],
    );
    const row = result.rows[0];

    return NextResponse.json({
      success: true,
      data: {
        token: row.token,
        path: `/share/${row.token}`,
        label: row.label,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
      },
    });
  } catch (error) {
    console.error('Error creating share link:', error);
    return NextResponse.json(
      { error: 'Failed to create share link', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
