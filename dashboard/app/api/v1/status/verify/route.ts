/**
 * GET|POST /api/v1/status/verify?token=...
 *
 * Verify a pending status page subscription — Issue #642. Public: the
 * single-use token in the verification message is the credential. GET is
 * supported so links in Telegram/webhook messages work when clicked.
 *
 * Responses:
 *   200 { success: true, status: 'verified' | 'already_verified' }
 *   410 { error, status: 'expired' }   — verification window closed; re-subscribe
 *   400 { error, status: 'invalid' }   — unknown/malformed token
 */
import { NextRequest, NextResponse } from 'next/server';
import { logger } from '@/lib/logger';
import { verifyStatusSubscriber } from '@/lib/status-subscribers';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

async function handle(token: string | null) {
  if (!token) {
    return NextResponse.json(
      { error: 'Missing verification token', code: 'BAD_REQUEST' },
      { status: 400 },
    );
  }

  try {
    const result = await verifyStatusSubscriber(token);
    switch (result) {
      case 'verified':
      case 'already_verified':
        return NextResponse.json({ success: true, status: result });
      case 'expired':
        return NextResponse.json(
          { error: 'Verification link expired — please subscribe again', code: 'EXPIRED', status: result },
          { status: 410 },
        );
      default:
        return NextResponse.json(
          { error: 'Invalid verification token', code: 'INVALID_TOKEN', status: result },
          { status: 400 },
        );
    }
  } catch (err) {
    if (String(err).includes('does not exist')) {
      return NextResponse.json(
        { error: 'Status subscriptions are not available yet', code: 'UNAVAILABLE' },
        { status: 503 },
      );
    }
    logger.error('Status verify failed', err as Error);
    return NextResponse.json(
      { error: 'Failed to verify subscription', code: 'INTERNAL_ERROR' },
      { status: 500 },
    );
  }
}

export async function GET(request: NextRequest) {
  return handle(request.nextUrl.searchParams.get('token'));
}

export async function POST(request: NextRequest) {
  let token: string | null = null;
  try {
    const body = await request.json();
    token = typeof body.token === 'string' ? body.token : null;
  } catch {
    // fall through to the missing-token 400
  }
  return handle(token);
}
