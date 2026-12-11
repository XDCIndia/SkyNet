/**
 * POST /api/v1/alerts/webhooks/test
 *
 * Send a test webhook (#727) through the durable delivery path: the payload
 * is HMAC-SHA256 signed when a secret is configured, persisted in the
 * delivery log, and attempted immediately (retries on failure are handled by
 * the WebhookDeliveryQueue sweeper).
 *
 * Body (either form):
 *   { channelId: UUID }                 — use a saved webhook channel's URL + secret
 *   { url: string, secret?: string }    — ad-hoc target (SSRF-guarded, #460)
 *
 * Response: { deliveryId, delivered, outcome, error? }
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withErrorHandling, ValidationError } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, requirePermission } from '@/lib/auth';
import { queryOne } from '@/lib/db';
import { webhookUrlValidationError } from '@/lib/public-host';
import { enqueueWebhookDelivery, processDeliveryById } from '@/lib/webhook-queue';

const TestWebhookBodySchema = z.union([
  z.object({ channelId: z.string().uuid() }),
  z.object({
    url: z.string().url(),
    secret: z.string().max(500).optional(),
  }),
]);

const TEST_PAYLOAD = {
  event: 'test_webhook',
  subject: 'SkyNet test webhook',
  message:
    'This is a test webhook from XDC SkyNet. If you received this with a valid X-SkyNet-Signature, your endpoint is configured correctly.',
  source: 'skynet-dashboard',
};

async function postHandler(request: NextRequest) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new ValidationError('Invalid JSON body');
  }

  const parsed = TestWebhookBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new ValidationError('Validation failed', parsed.error.issues.map((i) => ({
      field: i.path.join('.'),
      message: i.message,
      code: i.code,
    })));
  }

  let url: string;
  let secret: string | undefined;
  let channelId: string | null = null;

  if ('channelId' in parsed.data) {
    const channel = await queryOne(
      `SELECT id, channel_type, config FROM skynet.alert_channels WHERE id = $1`,
      [parsed.data.channelId]
    );
    if (!channel || channel.channel_type !== 'webhook') {
      return NextResponse.json(
        { success: false, error: 'Webhook channel not found', code: 'NOT_FOUND' },
        { status: 404 }
      );
    }
    const config = channel.config as Record<string, string>;
    if (!config.url) {
      throw new ValidationError('Channel is missing a webhook URL in its config.');
    }
    url = config.url;
    secret = config.secret;
    channelId = channel.id;
  } else {
    url = parsed.data.url;
    secret = parsed.data.secret;
    // #460 — ad-hoc targets get the same SSRF guard as saved channel configs.
    const reason = webhookUrlValidationError(url);
    if (reason) {
      throw new ValidationError(`Webhook URL rejected: ${reason}`, [
        { field: 'url', message: reason, code: 'custom' },
      ]);
    }
  }

  const payload = { ...TEST_PAYLOAD, timestamp: new Date().toISOString() };

  const deliveryId = await enqueueWebhookDelivery({ channelId, url, payload, secret });
  if (!deliveryId) {
    return NextResponse.json(
      { success: false, error: 'Webhook delivery log is unavailable (migration 141 not applied?)', code: 'STORAGE_UNAVAILABLE' },
      { status: 503 }
    );
  }

  const outcome = await processDeliveryById(deliveryId);

  return NextResponse.json({
    success: true,
    data: {
      deliveryId,
      delivered: outcome === 'delivered',
      outcome,
      ...(outcome === 'delivered'
        ? {}
        : { error: 'Webhook endpoint did not return a 2xx response. It will be retried with backoff — check the delivery log.' }),
    },
  });
}

export const POST = withErrorHandling(postHandler);
