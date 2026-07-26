/**
 * POST /api/v1/status/subscribe
 *
 * Subscribe to status page transition notifications — Issue #642. Public
 * (same precedent as GET /api/v1/status); the edge middleware's public rate
 * limit tier applies per IP.
 *
 * Body: { "channel": "webhook"|"telegram", "target": "<https-url|chat-id>" }
 *
 * Creates a 'pending' subscriber (skynet.status_subscribers, migration 156)
 * and sends a single-use verification message to the target via the alert
 * delivery layer. Raw tokens are only ever sent to the subscriber's own
 * channel — the API response deliberately carries no tokens and gives the
 * same generic answer whether or not the target was already subscribed, so
 * the endpoint cannot be used to enumerate subscribers.
 */
import { NextRequest, NextResponse } from 'next/server';
import { logger } from '@/lib/logger';
import {
  createStatusSubscriber,
  sendVerificationMessage,
  validateSubscriberTarget,
  VERIFICATION_TTL_HOURS,
  SUBSCRIBER_CHANNELS,
} from '@/lib/status-subscribers';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: 'Invalid JSON body', code: 'BAD_REQUEST' },
      { status: 400 },
    );
  }

  const channel = typeof body.channel === 'string' ? body.channel : '';
  const target = typeof body.target === 'string' ? body.target.trim() : '';

  const validationError = validateSubscriberTarget(channel, target);
  if (validationError) {
    return NextResponse.json(
      {
        error: validationError,
        code: 'BAD_REQUEST',
        channels: SUBSCRIBER_CHANNELS,
      },
      { status: 400 },
    );
  }

  try {
    const created = await createStatusSubscriber(channel as 'webhook' | 'telegram', target);
    const delivered = await sendVerificationMessage(created);

    return NextResponse.json(
      {
        success: true,
        message: delivered
          ? 'Verification sent — confirm via the link delivered to your channel.'
          : 'Subscription recorded, but the verification message could not be delivered yet — re-subscribe to retry.',
        verificationExpiresInHours: VERIFICATION_TTL_HOURS,
      },
      { status: 202 },
    );
  } catch (err) {
    if (String(err).includes('does not exist')) {
      return NextResponse.json(
        { error: 'Status subscriptions are not available yet', code: 'UNAVAILABLE' },
        { status: 503 },
      );
    }
    logger.error('Status subscribe failed', err as Error);
    return NextResponse.json(
      { error: 'Failed to create subscription', code: 'INTERNAL_ERROR' },
      { status: 500 },
    );
  }
}
