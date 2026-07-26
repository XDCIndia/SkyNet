/**
 * Status page subscriber notifications — Issue #642.
 *
 * Lets the public subscribe to overall-status transitions from the status
 * page (#641) and get notified through the channels the alert delivery layer
 * (lib/alert-delivery.ts) already speaks: webhook (durable, #727) and
 * Telegram.
 *
 * Flow:
 *   1. createStatusSubscriber() — validates the target (webhook URLs go
 *      through the #548 SSRF screen), inserts a 'pending' row with HASHED
 *      tokens, and returns the raw tokens exactly once so the route can send
 *      them to the subscriber's own channel as a verification message.
 *   2. verifyStatusSubscriber(token) — flips 'pending' → 'active'. Pending
 *      rows expire after STATUS_SUBSCRIBER_VERIFY_TTL_HOURS (default 24 h)
 *      and are purged by purgeExpiredStatusSubscribers().
 *   3. notifyStatusTransition() — fan-out to 'active' subscribers on an
 *      overall-status change (wired into lib/status-page.ts). Every failure
 *      increments failure_count; at MAX_DELIVERY_FAILURES the subscriber
 *      auto-unsubscribes so dead endpoints expire instead of retrying forever.
 *   4. unsubscribeStatusSubscriber(token) — capability-token unsubscribe,
 *      idempotent.
 *
 * SECURITY:
 *   - Tokens are 192 bits of CSPRNG entropy, base64url (same format as
 *     share links, #500); only SHA-256 hashes are stored (same "secrets stay
 *     out of the DB" rule as migration 141).
 *   - Token format is validated before any DB query, so a hostile token can
 *     never reach SQL (queries are parameterised anyway).
 *   - The telegram bot token comes from server env; only the chat_id is
 *     stored. Webhook targets carry no shared secret.
 */

import crypto from 'crypto';
import { query } from './db';
import { logger } from './logger';
import { webhookUrlValidationError } from './public-host';
import { sendTelegramAlert, sendWebhookAlertDurable } from './alert-delivery';
import type { OverallStatus, StatusPagePayload } from './status-page';

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

/** 24 bytes = 192 bits of entropy, base64url → exactly 32 chars (#500 format). */
export const SUBSCRIBER_TOKEN_REGEX = /^[A-Za-z0-9_-]{32}$/;

export function generateSubscriberToken(): string {
  return crypto.randomBytes(24).toString('base64url');
}

export function hashSubscriberToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** Cheap syntactic gate applied before any DB lookup. */
export function isValidSubscriberTokenFormat(token: string): boolean {
  return SUBSCRIBER_TOKEN_REGEX.test(token);
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export type SubscriberChannel = 'webhook' | 'telegram';

export const SUBSCRIBER_CHANNELS: readonly SubscriberChannel[] = ['webhook', 'telegram'];

/** Hours a pending subscription stays verifiable before it is purged. */
export const VERIFICATION_TTL_HOURS = Math.max(
  1,
  parseInt(process.env.STATUS_SUBSCRIBER_VERIFY_TTL_HOURS || '24', 10) || 24,
);

/** Consecutive delivery failures before a subscriber auto-unsubscribes. */
export const MAX_DELIVERY_FAILURES = 5;

/** Base URL for verification/unsubscribe links in outbound messages. */
function publicBaseUrl(): string {
  return (process.env.DASHBOARD_URL || 'https://xdc.openscan.ai').replace(/\/+$/, '');
}

export function verificationUrl(token: string): string {
  return `${publicBaseUrl()}/api/v1/status/verify?token=${token}`;
}

export function unsubscribeUrl(token: string): string {
  return `${publicBaseUrl()}/api/v1/status/unsubscribe?token=${token}`;
}

// ---------------------------------------------------------------------------
// Target validation
// ---------------------------------------------------------------------------

/** Telegram chat ids are numeric (negative for groups/channels). */
const TELEGRAM_CHAT_ID_REGEX = /^-?\d{1,20}$/;

/**
 * Returns an error string when the target is unacceptable for the channel,
 * null when valid. Webhook URLs go through the #548 SSRF screen.
 */
export function validateSubscriberTarget(channel: string, target: string): string | null {
  if (!SUBSCRIBER_CHANNELS.includes(channel as SubscriberChannel)) {
    return `channel must be one of: ${SUBSCRIBER_CHANNELS.join(', ')}`;
  }
  if (typeof target !== 'string' || target.length === 0 || target.length > 512) {
    return 'target must be a non-empty string of at most 512 characters';
  }
  if (channel === 'webhook') {
    return webhookUrlValidationError(target);
  }
  // telegram
  if (!TELEGRAM_CHAT_ID_REGEX.test(target)) {
    return 'telegram target must be a numeric chat id';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Row type
// ---------------------------------------------------------------------------

export interface StatusSubscriberRow {
  id: string;
  channel: SubscriberChannel;
  target: string;
  status: 'pending' | 'active' | 'unsubscribed';
  verified_at: string | Date | null;
  unsubscribed_at: string | Date | null;
  expires_at: string | Date;
  failure_count: number;
  last_notified_at: string | Date | null;
  created_at: string | Date;
}

function isMissingTable(err: unknown): boolean {
  return String(err).includes('does not exist');
}

// ---------------------------------------------------------------------------
// Subscribe / verify / unsubscribe
// ---------------------------------------------------------------------------

export interface CreatedSubscriber {
  id: string;
  channel: SubscriberChannel;
  target: string;
  /** Raw single-use verification token — returned once, never stored. */
  verificationToken: string;
  /** Raw long-lived unsubscribe capability token — returned once, never stored. */
  unsubscribeToken: string;
  expiresAt: Date;
}

/**
 * Create (or re-pend) a subscription. Re-subscribing the same
 * (channel, target) rotates the tokens and resets the row to 'pending', so a
 * fresh verification is always required before notifications resume.
 */
export async function createStatusSubscriber(
  channel: SubscriberChannel,
  target: string,
): Promise<CreatedSubscriber> {
  const validationError = validateSubscriberTarget(channel, target);
  if (validationError) {
    throw new Error(validationError);
  }

  const verificationToken = generateSubscriberToken();
  const unsubscribeToken = generateSubscriberToken();
  const expiresAt = new Date(Date.now() + VERIFICATION_TTL_HOURS * 60 * 60 * 1000);

  const result = await query<{ id: string }>(
    `INSERT INTO skynet.status_subscribers
       (channel, target, status, verification_token_hash, unsubscribe_token_hash, expires_at)
     VALUES ($1, $2, 'pending', $3, $4, $5)
     ON CONFLICT (channel, target) DO UPDATE SET
       status = 'pending',
       verification_token_hash = EXCLUDED.verification_token_hash,
       unsubscribe_token_hash = EXCLUDED.unsubscribe_token_hash,
       expires_at = EXCLUDED.expires_at,
       verified_at = NULL,
       unsubscribed_at = NULL,
       failure_count = 0,
       last_notified_at = NULL
     RETURNING id`,
    [channel, target, hashSubscriberToken(verificationToken), hashSubscriberToken(unsubscribeToken), expiresAt],
  );

  const row = result.rows[0];
  if (!row) throw new Error('failed to create status subscriber');

  return {
    id: row.id,
    channel,
    target,
    verificationToken,
    unsubscribeToken,
    expiresAt,
  };
}

export type VerifyResult = 'verified' | 'already_verified' | 'expired' | 'invalid';

/** Single-use verification: pending → active, honouring expires_at. */
export async function verifyStatusSubscriber(token: string): Promise<VerifyResult> {
  if (!isValidSubscriberTokenFormat(token)) return 'invalid';

  const result = await query<StatusSubscriberRow>(
    `SELECT * FROM skynet.status_subscribers WHERE verification_token_hash = $1`,
    [hashSubscriberToken(token)],
  );
  const row = result.rows[0];
  if (!row) return 'invalid';
  if (row.status === 'active') return 'already_verified';
  if (row.status !== 'pending') return 'invalid';
  if (new Date(row.expires_at).getTime() < Date.now()) return 'expired';

  await query(
    `UPDATE skynet.status_subscribers
        SET status = 'active', verified_at = NOW()
      WHERE id = $1`,
    [row.id],
  );
  return 'verified';
}

export type UnsubscribeResult = 'unsubscribed' | 'already_unsubscribed' | 'invalid';

/** Capability-token unsubscribe. Idempotent: re-using a token is a no-op. */
export async function unsubscribeStatusSubscriber(token: string): Promise<UnsubscribeResult> {
  if (!isValidSubscriberTokenFormat(token)) return 'invalid';

  const result = await query<Pick<StatusSubscriberRow, 'id' | 'status'>>(
    `SELECT id, status FROM skynet.status_subscribers WHERE unsubscribe_token_hash = $1`,
    [hashSubscriberToken(token)],
  );
  const row = result.rows[0];
  if (!row) return 'invalid';
  if (row.status === 'unsubscribed') return 'already_unsubscribed';

  await query(
    `UPDATE skynet.status_subscribers
        SET status = 'unsubscribed', unsubscribed_at = NOW()
      WHERE id = $1`,
    [row.id],
  );
  return 'unsubscribed';
}

/**
 * Expiry sweep: delete pending rows whose verification window has closed.
 * Returns the number of rows purged. Tolerates the table not existing yet
 * (migration 156 not applied) so it is safe to call from any scheduler.
 */
export async function purgeExpiredStatusSubscribers(): Promise<number> {
  try {
    const result = await query(
      `DELETE FROM skynet.status_subscribers
        WHERE status = 'pending' AND expires_at < NOW()`,
    );
    return result.rowCount ?? 0;
  } catch (err) {
    if (!isMissingTable(err)) {
      logger.warn('Status subscribers: expiry sweep failed', { error: String(err) });
    }
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

async function listActiveStatusSubscribers(): Promise<StatusSubscriberRow[]> {
  try {
    const result = await query<StatusSubscriberRow>(
      `SELECT * FROM skynet.status_subscribers WHERE status = 'active'`,
    );
    return result.rows;
  } catch (err) {
    // Pre-migration or DB trouble: no fan-out, never break the status page.
    if (!isMissingTable(err)) {
      logger.warn('Status subscribers: listing failed', { error: String(err) });
    }
    return [];
  }
}

/** Text rendering for Telegram (HTML parse mode — all content is fixed strings). */
function formatTelegramStatusMessage(
  previous: OverallStatus,
  payload: StatusPagePayload,
): string {
  const label = (s: string) => s.replace(/_/g, ' ');
  const emoji =
    payload.overall === 'operational' ? '✅' : payload.overall === 'major_outage' ? '🔴' : '🟡';
  let message = `${emoji} <b>XDC Network status: ${label(payload.overall).toUpperCase()}</b>\n\n`;
  message += `Previously: ${label(previous)}\n`;
  for (const network of payload.networks) {
    message += `• ${network.name}: ${label(network.status)}\n`;
  }
  message += `• SkyNet platform: ${label(payload.platform.status)}\n`;
  message += `\n<a href="${publicBaseUrl()}/status">View status page</a>`;
  return message;
}

/** JSON rendering for webhooks. */
export function buildStatusTransitionPayload(
  previous: OverallStatus,
  payload: StatusPagePayload,
): Record<string, unknown> {
  return {
    type: 'status_transition',
    previous,
    current: payload.overall,
    generated_at: payload.generatedAt,
    networks: payload.networks.map((n) => ({ network: n.network, status: n.status })),
    platform_status: payload.platform.status,
    status_url: `${publicBaseUrl()}/status`,
    note: 'Use the unsubscribe link from your verification message to stop these notifications.',
  };
}

async function recordDeliveryOutcome(subscriberId: string, ok: boolean): Promise<void> {
  try {
    if (ok) {
      await query(
        `UPDATE skynet.status_subscribers
            SET last_notified_at = NOW(), failure_count = 0
          WHERE id = $1`,
        [subscriberId],
      );
    } else {
      // Dead endpoints expire: auto-unsubscribe after MAX_DELIVERY_FAILURES
      // consecutive failures.
      await query(
        `UPDATE skynet.status_subscribers
            SET failure_count = failure_count + 1,
                status = CASE WHEN failure_count + 1 >= $2 THEN 'unsubscribed' ELSE status END,
                unsubscribed_at = CASE WHEN failure_count + 1 >= $2 THEN NOW() ELSE unsubscribed_at END
          WHERE id = $1`,
        [subscriberId, MAX_DELIVERY_FAILURES],
      );
    }
  } catch (err) {
    logger.warn('Status subscribers: delivery outcome update failed', {
      error: String(err),
    });
  }
}

export interface NotifyResult {
  attempted: number;
  succeeded: number;
}

/**
 * Fan a status transition out to every verified subscriber through the
 * existing alert delivery layer. Never throws — a delivery problem must not
 * break the status page that triggered it.
 */
export async function notifyStatusTransition(
  previous: OverallStatus,
  payload: StatusPagePayload,
): Promise<NotifyResult> {
  const subscribers = await listActiveStatusSubscribers();
  if (subscribers.length === 0) return { attempted: 0, succeeded: 0 };

  const webhookPayload = buildStatusTransitionPayload(previous, payload);
  const telegramMessage = formatTelegramStatusMessage(previous, payload);
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  let succeeded = 0;

  for (const subscriber of subscribers) {
    let delivered = false;
    try {
      if (subscriber.channel === 'webhook') {
        delivered = await sendWebhookAlertDurable(subscriber.target, webhookPayload);
      } else if (subscriber.channel === 'telegram' && botToken) {
        delivered = await sendTelegramAlert(botToken, subscriber.target, telegramMessage);
      }
    } catch (err) {
      logger.warn('Status subscribers: delivery failed', {
        channel: subscriber.channel,
        error: String(err),
      });
    }
    if (delivered) succeeded++;
    await recordDeliveryOutcome(subscriber.id, delivered);
  }

  return { attempted: subscribers.length, succeeded };
}

/**
 * Send the verification message to a fresh subscriber's own channel. Returns
 * false when delivery failed so the route can surface a retry hint — the row
 * stays 'pending' either way and can be re-created.
 */
export async function sendVerificationMessage(created: CreatedSubscriber): Promise<boolean> {
  const verify = verificationUrl(created.verificationToken);
  const unsubscribe = unsubscribeUrl(created.unsubscribeToken);
  try {
    if (created.channel === 'webhook') {
      return await sendWebhookAlertDurable(created.target, {
        type: 'status_subscription_verification',
        verify_url: verify,
        unsubscribe_url: unsubscribe,
        expires_at: created.expiresAt.toISOString(),
        status_url: `${publicBaseUrl()}/status`,
      });
    }
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    if (!botToken) return false;
    const message =
      `🔔 <b>Confirm your XDC status page subscription</b>\n\n` +
      `<a href="${verify}">Verify subscription</a> (expires in ${VERIFICATION_TTL_HOURS}h)\n\n` +
      `To stop notifications at any time: <a href="${unsubscribe}">unsubscribe</a>`;
    return await sendTelegramAlert(botToken, created.target, message);
  } catch (err) {
    logger.warn('Status subscribers: verification message failed', {
      channel: created.channel,
      error: String(err),
    });
    return false;
  }
}
