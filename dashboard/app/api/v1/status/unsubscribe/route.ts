/**
 * GET|POST /api/v1/status/unsubscribe?token=...
 *
 * Unsubscribe from status page notifications — Issue #642. Public: the
 * long-lived capability token embedded in the verification message is the
 * credential. Idempotent — re-using a token reports success. GET is
 * supported so the link works when clicked.
 */
import { NextRequest, NextResponse } from 'next/server';
import { logger } from '@/lib/logger';
import { unsubscribeStatusSubscriber } from '@/lib/status-subscribers';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

async function handle(token: string | null) {
  if (!token) {
    return NextResponse.json(
      { error: 'Missing unsubscribe token', code: 'BAD_REQUEST' },
      { status: 400 },
    );
  }

  try {
    const result = await unsubscribeStatusSubscriber(token);
    switch (result) {
      case 'unsubscribed':
      case 'already_unsubscribed':
        return NextResponse.json({ success: true, status: result });
      default:
        return NextResponse.json(
          { error: 'Invalid unsubscribe token', code: 'INVALID_TOKEN', status: result },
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
    logger.error('Status unsubscribe failed', err as Error);
    return NextResponse.json(
      { error: 'Failed to unsubscribe', code: 'INTERNAL_ERROR' },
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
