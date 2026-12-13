/**
 * POST /api/v1/alerts/webhooks/deliveries/:id/replay
 *
 * One-click replay (#727): reset a delivery row to 'pending' with a fresh
 * attempt budget and run the first re-attempt inline; remaining retries are
 * left to the WebhookDeliveryQueue sweeper. The exact original payload and
 * HMAC signature are re-sent.
 *
 * Auth required — replay re-fires a POST at an operator-configured URL.
 *
 * Response: { deliveryId, replayed: true, outcome: 'delivered' | 'failed' | 'retried' }
 */

import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import { replayWebhookDelivery, processDeliveryById } from '@/lib/webhook-queue';

async function postHandler(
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

  let found: boolean;
  try {
    found = await replayWebhookDelivery(id);
  } catch (err) {
    // Table missing (migration 141 not applied)
    return NextResponse.json(
      { success: false, error: 'Webhook delivery log is unavailable', code: 'STORAGE_UNAVAILABLE' },
      { status: 503 }
    );
  }

  if (!found) {
    return NextResponse.json(
      { success: false, error: 'Delivery not found', code: 'NOT_FOUND' },
      { status: 404 }
    );
  }

  const outcome = await processDeliveryById(id);

  return NextResponse.json({
    success: true,
    data: { deliveryId: id, replayed: true, outcome },
  });
}

// Next route type validation rejects the wrapper's optional second argument
// on dynamic routes — export an exact-signature delegate instead (#658).
const wrappedPost = withErrorHandling(postHandler);
export const POST = (
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) => wrappedPost(request, context);
