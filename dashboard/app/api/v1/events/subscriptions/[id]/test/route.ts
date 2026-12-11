/**
 * POST /api/v1/events/subscriptions/:id/test
 *
 * Send a synthetic "test.ping" event to one subscription's webhook URL
 * (#755), bypassing its filters, so operators can verify receiver wiring and
 * HMAC signature validation end to end. Delivery goes through the durable
 * queue (#727): first attempt inline, retries left to the sweeper.
 *
 * Auth required — this re-fires a POST at an operator-configured URL.
 *
 * Response: { subscriptionId, deliveryId, outcome }
 */

import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import { getSubscription } from '@/lib/event-subscriptions';
import { enqueueWebhookDelivery, processDeliveryById } from '@/lib/webhook-queue';

type RouteContext = { params: Promise<{ id: string }> };

async function postHandler(request: NextRequest, { params }: RouteContext) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const { id } = await params;

  let subscription;
  try {
    subscription = await getSubscription(id);
  } catch {
    return NextResponse.json(
      { success: false, error: 'Event subscriptions are unavailable', code: 'STORAGE_UNAVAILABLE' },
      { status: 503 }
    );
  }
  if (!subscription) {
    return NextResponse.json(
      { success: false, error: 'Subscription not found', code: 'NOT_FOUND' },
      { status: 404 }
    );
  }

  const payload = {
    id: crypto.randomUUID(),
    type: 'test.ping',
    timestamp: new Date().toISOString(),
    data: { message: 'SkyNet event subscription test delivery' },
    subscription: { id: subscription.id, name: subscription.name },
  };

  const deliveryId = await enqueueWebhookDelivery({
    url: subscription.url,
    payload,
    secret: subscription.secret ?? undefined,
  });
  if (!deliveryId) {
    return NextResponse.json(
      { success: false, error: 'Webhook delivery queue is unavailable', code: 'STORAGE_UNAVAILABLE' },
      { status: 503 }
    );
  }

  const outcome = await processDeliveryById(deliveryId);

  return NextResponse.json({
    success: true,
    data: { subscriptionId: id, deliveryId, outcome },
  });
}

// Exact-signature delegate — see #658.
const wrappedPost = withErrorHandling(postHandler);
export const POST = (request: NextRequest, context: RouteContext) => wrappedPost(request, context);
