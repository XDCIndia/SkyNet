/**
 * Alert-channel / event-subscription delivery health (#1165).
 *
 * recordDelivery() is called once per FINAL delivery outcome:
 *   success -> counter reset
 *   failure -> counter + 1, last_error saved; at CHANNEL_MAX_FAILURES the row
 *              is paused (paused_at) and the operator is told through a
 *              DIFFERENT, un-paused channel -- never the paused one.
 * Delivery paths skip paused rows (lib/db/queries/alert-channel-ops.ts,
 * lib/event-subscriptions.ts). A manual resume clears the state.
 *
 * Never throws: health bookkeeping must not break delivery.
 */

import { logger } from '@/lib/logger';
import {
  bumpDeliveryFailure,
  listNoticeChannels,
  resetDeliveryHealth,
  type ActiveChannelRow,
  type HealthOutcome,
  type HealthTable,
} from '@/lib/db/queries/alert-channel-ops';
import { deliverToOnCallChannel, type AlertDriverPayload } from '@/lib/alert-drivers';

export function getMaxChannelFailures(): number {
  return Math.max(1, parseInt(process.env.CHANNEL_MAX_FAILURES || '10', 10) || 10);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Send one notice through a single channel row. Returns delivery success. */
async function sendNotice(channel: ActiveChannelRow, payload: AlertDriverPayload): Promise<boolean> {
  const config = channel.config || {};
  // Lazy import: alert-delivery imports webhook-queue, which imports this module.
  const delivery = await import('@/lib/alert-delivery');
  switch (channel.channel_type) {
    case 'telegram': {
      const token = config.botToken || config.bot_token;
      const chatId = config.chatId || config.chat_id;
      if (!token || !chatId) return false;
      return delivery.sendTelegramAlert(
        token,
        chatId,
        `<b>${escapeHtml(payload.title)}</b>\n\n${escapeHtml(payload.message)}`
      );
    }
    case 'webhook':
      if (!config.url) return false;
      return delivery.sendWebhookAlert(
        config.url,
        { event: 'channel_paused', title: payload.title, message: payload.message, severity: payload.severity, timestamp: new Date().toISOString() },
        config.secret
      );
    default:
      return deliverToOnCallChannel(channel.channel_type, config, payload);
  }
}

async function notifyPaused(table: HealthTable, id: string, outcome: HealthOutcome, error: string): Promise<void> {
  const kind = table === 'alert_channels' ? 'channel' : 'event subscription';
  const payload: AlertDriverPayload = {
    severity: 'critical',
    title: `Alert ${kind} paused: ${outcome.name}`,
    message:
      `"${outcome.name}" failed ${outcome.consecutiveFailures} deliveries in a row and was paused. ` +
      `Last error: ${error.slice(0, 200)}. Fix the endpoint, then resume it.`,
    fingerprint: `channel-paused:${table}:${id}`,
    status: 'active',
  };
  const recipients = await listNoticeChannels(table === 'alert_channels' ? id : null);
  let sent = 0;
  for (const channel of recipients) {
    try {
      if (await sendNotice(channel, payload)) sent++;
    } catch (err) {
      logger.warn('[ChannelHealth] pause notice delivery threw', {
        via: channel.id,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (sent === 0) {
    logger.error(
      `[ChannelHealth] ${kind} "${outcome.name}" paused after ${outcome.consecutiveFailures} failures and NO other channel could be notified`
    );
  }
}

export async function recordDelivery(
  table: HealthTable,
  id: string | null | undefined,
  ok: boolean,
  error?: string
): Promise<void> {
  if (!id) return; // env-var fallback channels have no row
  try {
    if (ok) {
      await resetDeliveryHealth(table, id);
      return;
    }
    const message = error || 'delivery failed';
    const outcome = await bumpDeliveryFailure(table, id, message, getMaxChannelFailures());
    if (outcome?.newlyPaused) {
      logger.error(`[ChannelHealth] ${table} ${id} auto-paused after ${outcome.consecutiveFailures} consecutive failures`);
      await notifyPaused(table, id, outcome, message);
    }
  } catch (err) {
    // Missing columns (migration 245 not applied) or a transient DB error.
    logger.warn('[ChannelHealth] could not record delivery outcome', {
      table,
      message: err instanceof Error ? err.message : String(err),
    });
  }
}
