/**
 * POST /api/v1/alerts/channels/test
 *
 * Fire a test alert to a specific saved channel and return delivery result.
 * Auth required (Bearer token — CSRF skipped per Sprint 7 #305).
 * Uses Sprint 11 zod pattern for body validation.
 *
 * Body:  { channelId: UUID }
 * Response: { delivered: boolean; latencyMs: number; error?: string }
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withErrorHandling, ValidationError } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, requirePermission } from '@/lib/auth';
import { queryOne } from '@/lib/db';
import { sendTelegramAlert, sendWebhookAlert } from '@/lib/alert-delivery';
import { deliverToOnCallChannel } from '@/lib/alert-drivers';

const TestAlertBodySchema = z.object({
  channelId: z.string().uuid(),
});

const TEST_SUBJECT = 'SkyNet test alert';
const TEST_BODY =
  'This is a test alert from XDC SkyNet. If you received this, your channel is configured correctly.';

async function postHandler(request: NextRequest) {
  // Auth required
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return unauthorizedResponse(auth.error);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  // Validate body (Sprint 11 pattern)
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new ValidationError('Invalid JSON body');
  }

  const parsed = TestAlertBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new ValidationError('Validation failed', parsed.error.issues.map((i) => ({
      field: i.path.join('.'),
      message: i.message,
      code: i.code,
    })));
  }

  const { channelId } = parsed.data;

  // Look up channel (use raw config — not masked)
  const channel = await queryOne(
    `SELECT id, name, channel_type, config, is_active
     FROM skynet.alert_channels
     WHERE id = $1`,
    [channelId]
  );

  if (!channel) {
    return NextResponse.json(
      { success: false, error: 'Channel not found', code: 'NOT_FOUND' },
      { status: 404 }
    );
  }

  const config = channel.config as Record<string, string>;
  const channelType: string = channel.channel_type;

  const t0 = Date.now();
  let delivered = false;
  let errorMsg: string | undefined;

  try {
    if (channelType === 'telegram') {
      const token = config.botToken || config.bot_token;
      const chatId = config.chatId || config.chat_id;
      if (!token || !chatId) {
        errorMsg = 'Channel is missing botToken or chatId in its config.';
      } else {
        const msg = `<b>${TEST_SUBJECT}</b>\n\n${TEST_BODY}`;
        delivered = await sendTelegramAlert(token, chatId, msg);
        if (!delivered) errorMsg = 'Telegram API returned a non-OK response. Check bot token and chat ID.';
      }
    } else if (channelType === 'webhook') {
      const url = config.url;
      if (!url) {
        errorMsg = 'Channel is missing a webhook URL in its config.';
      } else {
        const payload = {
          event: 'test_alert',
          subject: TEST_SUBJECT,
          message: TEST_BODY,
          timestamp: new Date().toISOString(),
          source: 'skynet-dashboard',
        };
        delivered = await sendWebhookAlert(url, payload, config.secret);
        if (!delivered) errorMsg = 'Webhook endpoint returned a non-OK response. Check the URL and ensure it accepts POST requests.';
      }
    } else if (channelType === 'slack' || channelType === 'discord' || channelType === 'pagerduty' || channelType === 'opsgenie') {
      // #497 on-call drivers — config keys are validated at save time; the
      // driver reports false when required keys are absent.
      delivered = await deliverToOnCallChannel(channelType, config, {
        severity: 'info',
        title: TEST_SUBJECT,
        message: TEST_BODY,
        fingerprint: `skynet-test-${channelId}`,
        status: 'active',
      });
      if (!delivered) {
        errorMsg = `${channelType} delivery failed. Check the channel config (webhookUrl / routingKey / apiKey) and that the endpoint accepts posts.`;
      }
    } else if (channelType === 'email') {
      // Email transport is complex (requires nodemailer which is not imported here).
      // For now, signal that email test is not yet implemented at the network level.
      errorMsg = 'Test delivery for email channels is not yet supported. Save the channel and wait for a real alert to verify.';
    } else {
      errorMsg = `Unknown channel type: ${channelType}`;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    errorMsg = `Delivery threw an exception: ${message}`;
  }

  const latencyMs = Date.now() - t0;

  return NextResponse.json(
    {
      success: true,
      data: {
        delivered,
        latencyMs,
        ...(errorMsg ? { error: errorMsg } : {}),
      },
    },
    { status: 200 }
  );
}

export const POST = withErrorHandling(postHandler);
