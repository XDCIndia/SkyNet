/**
 * Durable webhook delivery queue for XDC SkyNet
 * Issue #727: retry queue with exponential backoff, HMAC-SHA256 payload
 * signing, a persisted delivery log (skynet.webhook_deliveries, migration
 * 141), and replay support.
 *
 * Flow:
 *   1. enqueueWebhookDelivery() persists the exact body plus a pre-computed
 *      HMAC signature (the shared secret itself is never stored).
 *   2. The first attempt runs inline (processDeliveryById) so alert latency
 *      is unchanged versus the old fire-and-forget POST.
 *   3. Failures stay 'pending' with next_attempt_at = now + backoff; the
 *      WebhookDeliveryQueue background job (startWebhookDeliveryWorker)
 *      sweeps due rows until they deliver or exhaust max_attempts.
 *   4. replayWebhookDelivery() resets a row for one-click redelivery of the
 *      exact original payload + signature.
 *
 * Deliveries are at-least-once: a crash between claim and outcome update
 * leaves the row pending and it will be sent again.
 */

import { createHmac } from 'crypto';
import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { reportJobRun } from '@/lib/job-monitor';
import { guardedFetch, GuardedFetchRefusedError } from '@/lib/guarded-fetch';
import { recordDelivery } from '@/lib/channel-health';
import { startSpan, formatTraceparent } from '@/lib/otel';

export const WEBHOOK_SIGNATURE_HEADER = 'X-SkyNet-Signature';
export const WEBHOOK_DELIVERY_HEADER = 'X-SkyNet-Delivery';
const USER_AGENT = 'XDC-SkyNet-Alert/1.0';
const RESPONSE_BODY_LIMIT = 500;
const REQUEST_TIMEOUT_MS = 10_000;

export interface WebhookRetryConfig {
  maxAttempts: number;
  baseBackoffMs: number;
  maxBackoffMs: number;
}

export function getWebhookRetryConfig(): WebhookRetryConfig {
  return {
    maxAttempts: Math.max(1, parseInt(process.env.WEBHOOK_MAX_ATTEMPTS || '8', 10) || 8),
    baseBackoffMs: Math.max(1000, parseInt(process.env.WEBHOOK_BASE_BACKOFF_MS || '30000', 10) || 30_000),
    maxBackoffMs: Math.max(1000, parseInt(process.env.WEBHOOK_MAX_BACKOFF_MS || '1800000', 10) || 1_800_000),
  };
}

/**
 * HMAC-SHA256 signature of the exact request body, in the common
 * "sha256=<hex>" format (GitHub-style). Receivers verify by recomputing the
 * HMAC over the raw request body with the channel's shared secret.
 */
export function signWebhookPayload(body: string, secret: string): string {
  return 'sha256=' + createHmac('sha256', secret).update(body, 'utf8').digest('hex');
}

/**
 * Exponential backoff after a failed attempt (1-based: the attempt that just
 * failed), with ±20% jitter, capped at maxBackoffMs.
 */
export function computeBackoffMs(failedAttempt: number, config: WebhookRetryConfig = getWebhookRetryConfig()): number {
  const exp = config.baseBackoffMs * 2 ** Math.max(0, failedAttempt - 1);
  const jittered = exp * (0.8 + Math.random() * 0.4);
  return Math.min(Math.round(jittered), config.maxBackoffMs);
}

export interface WebhookDeliveryRow {
  id: string;
  channel_id: string | null;
  /** event_subscriptions.id for subscription deliveries (migration 245). */
  subscription_id?: string | null;
  url: string;
  payload: string;
  signature: string | null;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  max_attempts: number;
  next_attempt_at: string;
  last_attempt_at: string | null;
  response_status: number | null;
  response_body: string | null;
  error: string | null;
  duration_ms: number | null;
  created_at: string;
  delivered_at: string | null;
}

export interface EnqueueWebhookInput {
  /** alert_channels.id when the delivery belongs to a saved channel. */
  channelId?: string | null;
  /** event_subscriptions.id -- lets a final failure feed the subscription's health counter (#1165). */
  subscriptionId?: string | null;
  url: string;
  payload: unknown;
  /** Shared HMAC secret from the channel config (never persisted). */
  secret?: string;
  maxAttempts?: number;
}

function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * Persist a webhook delivery (status 'pending', due immediately) and return
 * its id. Returns null when the table is unavailable (migration 141 not
 * applied yet) so callers can fall back to a direct send.
 */
export async function enqueueWebhookDelivery(input: EnqueueWebhookInput): Promise<string | null> {
  const body = JSON.stringify(input.payload);
  const signature = input.secret ? signWebhookPayload(body, input.secret) : null;
  const maxAttempts = input.maxAttempts ?? getWebhookRetryConfig().maxAttempts;

  try {
    // subscription_id (migration 245) is only referenced when supplied so
    // channel deliveries keep working before the migration is applied.
    const result = input.subscriptionId
      ? await query(
          `INSERT INTO skynet.webhook_deliveries
             (channel_id, url, payload, signature, max_attempts, subscription_id)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING id`,
          [input.channelId ?? null, input.url, body, signature, maxAttempts, input.subscriptionId]
        )
      : await query(
          `INSERT INTO skynet.webhook_deliveries
             (channel_id, url, payload, signature, max_attempts)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING id`,
          [input.channelId ?? null, input.url, body, signature, maxAttempts]
        );
    return result.rows[0]?.id ?? null;
  } catch (err) {
    logger.warn('[WebhookQueue] failed to enqueue delivery (migration 141 applied?)', {
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

interface AttemptOutcome {
  ok: boolean;
  responseStatus: number | null;
  responseBody: string | null;
  error: string | null;
  durationMs: number;
}

/**
 * Single HTTP attempt of a queued delivery. Never throws. redirect:'manual'
 * + non-2xx-as-failure closes the redirect-to-internal-host bypass (#460).
 *
 * #965: this is the single fetch chokepoint for every webhook delivery
 * path in the app (alert channels, event subscriptions, status-page
 * subscribers, escalation) — row.url was only screened once, at write
 * time, by webhookUrlValidationError(). guardedFetch() re-screens the
 * resolved host right before the network call (closing the
 * registration-time-vs-delivery-time DNS-rebinding window) and refuses
 * redirects; a refusal surfaces as an ordinary failed attempt (retried with
 * backoff same as any other network error) rather than a silent success.
 */
async function attemptDelivery(row: WebhookDeliveryRow): Promise<AttemptOutcome> {
  const t0 = Date.now();
  // #1134: span + traceparent per delivery (no-op unless OTLP is configured).
  const span = startSpan('webhook.delivery', { attributes: { 'webhook.delivery_id': row.id } });
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      [WEBHOOK_DELIVERY_HEADER]: row.id,
    };
    if (span.context.sampled) headers.traceparent = formatTraceparent(span.context);
    if (row.signature) headers[WEBHOOK_SIGNATURE_HEADER] = row.signature;

    const res = await guardedFetch(row.url, {
      method: 'POST',
      headers,
      body: row.payload,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      context: `webhook delivery ${row.id}`,
    });

    const text = await res.text().catch(() => '');
    span.setAttribute('http.status_code', res.status);
    if (res.status >= 300) span.setError(`status ${res.status}`);
    span.end();
    return {
      ok: res.status >= 200 && res.status < 300,
      responseStatus: res.status,
      responseBody: text.slice(0, RESPONSE_BODY_LIMIT) || null,
      error: null,
      durationMs: Date.now() - t0,
    };
  } catch (err) {
    // GuardedFetchRefusedError is already logged loudly (host + reason)
    // inside guardedFetch — no double-logging needed here, just fold it
    // into the same failure/retry path as any other delivery error.
    const error = err instanceof GuardedFetchRefusedError ? err.message : toError(err).message;
    span.setError(error);
    span.end();
    return {
      ok: false,
      responseStatus: null,
      responseBody: null,
      error,
      durationMs: Date.now() - t0,
    };
  }
}

/**
 * Claim a due delivery row (guards against the web process and the worker
 * sweeping the same row), run the HTTP attempt, and record the outcome:
 * delivered → 'delivered'; budget exhausted → 'failed'; otherwise stay
 * 'pending' with the next backoff slot.
 */
export async function processDeliveryById(
  id: string
): Promise<'delivered' | 'failed' | 'retried' | 'skipped'> {
  let claimed: WebhookDeliveryRow | undefined;
  try {
    const res = await query(
      `UPDATE skynet.webhook_deliveries
          SET attempts = attempts + 1, last_attempt_at = NOW()
        WHERE id = $1 AND status = 'pending' AND next_attempt_at <= NOW()
        RETURNING *`,
      [id]
    );
    claimed = res.rows[0];
  } catch (err) {
    logger.error('[WebhookQueue] failed to claim delivery', toError(err), { deliveryId: id });
    return 'skipped';
  }
  if (!claimed) return 'skipped'; // already delivered/failed or claimed by another process

  const outcome = await attemptDelivery(claimed);

  const delivered = outcome.ok;
  const exhausted = !delivered && claimed.attempts >= claimed.max_attempts;
  const status = delivered ? 'delivered' : exhausted ? 'failed' : 'pending';

  try {
    if (status === 'pending') {
      const backoffMs = computeBackoffMs(claimed.attempts);
      await query(
        `UPDATE skynet.webhook_deliveries
            SET status = 'pending',
                next_attempt_at = NOW() + $2 * INTERVAL '1 millisecond',
                response_status = $3, response_body = $4, error = $5, duration_ms = $6
          WHERE id = $1`,
        [id, backoffMs, outcome.responseStatus, outcome.responseBody, outcome.error, outcome.durationMs]
      );
    } else {
      await query(
        `UPDATE skynet.webhook_deliveries
            SET status = $2,
                delivered_at = CASE WHEN $2 = 'delivered' THEN NOW() ELSE NULL END,
                response_status = $3, response_body = $4, error = $5, duration_ms = $6
          WHERE id = $1`,
        [id, status, outcome.responseStatus, outcome.responseBody, outcome.error, outcome.durationMs]
      );
    }
  } catch (err) {
    logger.error('[WebhookQueue] failed to record delivery outcome', toError(err), { deliveryId: id });
  }

  // #1165: feed the persisted health counter on FINAL outcomes only (a
  // retryable failure is not a failure yet).
  if (delivered || status === 'failed') {
    const error = outcome.error || (outcome.responseStatus ? `HTTP ${outcome.responseStatus}` : 'delivery failed');
    if (claimed.channel_id) await recordDelivery('alert_channels', claimed.channel_id, delivered, error);
    if (claimed.subscription_id) await recordDelivery('event_subscriptions', claimed.subscription_id, delivered, error);
  }

  if (!delivered) {
    logger.warn('[WebhookQueue] webhook delivery attempt failed', {
      deliveryId: id,
      url: claimed.url,
      attempt: claimed.attempts,
      maxAttempts: claimed.max_attempts,
      status,
      responseStatus: outcome.responseStatus,
      error: outcome.error,
    });
  }

  return delivered ? 'delivered' : status === 'failed' ? 'failed' : 'retried';
}

export interface SweepResult {
  claimed: number;
  delivered: number;
  retried: number;
  failed: number;
}

/**
 * Sweep due deliveries (retry queue tick). Called by the
 * WebhookDeliveryQueue background job.
 */
export async function processDueWebhookDeliveries(limit = 25): Promise<SweepResult> {
  const result: SweepResult = { claimed: 0, delivered: 0, retried: 0, failed: 0 };

  let due: Array<{ id: string }>;
  try {
    const res = await query(
      `SELECT id FROM skynet.webhook_deliveries
        WHERE status = 'pending' AND next_attempt_at <= NOW()
        ORDER BY next_attempt_at
        LIMIT $1`,
      [limit]
    );
    due = res.rows;
  } catch (err) {
    // Table may not exist yet (migration 141 not applied) — stay quiet, the
    // enqueue path already logs once per delivery.
    logger.warn('[WebhookQueue] sweep query failed', {
      message: err instanceof Error ? err.message : String(err),
    });
    return result;
  }

  for (const row of due) {
    const outcome = await processDeliveryById(row.id);
    if (outcome === 'skipped') continue;
    result.claimed++;
    if (outcome === 'delivered') result.delivered++;
    else if (outcome === 'failed') result.failed++;
    else result.retried++;
  }

  return result;
}

/**
 * One-click replay: reset any delivery row to 'pending' with a fresh attempt
 * budget so the sweeper (or the immediate attempt below) re-sends the exact
 * original payload + signature. Returns false when the id doesn't exist.
 */
export async function replayWebhookDelivery(id: string): Promise<boolean> {
  const res = await query(
    `UPDATE skynet.webhook_deliveries
        SET status = 'pending', attempts = 0,
            next_attempt_at = NOW(), last_attempt_at = NULL,
            response_status = NULL, response_body = NULL,
            error = NULL, duration_ms = NULL, delivered_at = NULL
      WHERE id = $1
      RETURNING id`,
    [id]
  );
  return (res.rows.length ?? 0) > 0;
}

// ─────────────────────────────────────────────────────────────
// Scheduler — retry sweeper (services/background-jobs.ts)
// ─────────────────────────────────────────────────────────────

let _sweepInterval: NodeJS.Timeout | null = null;

export function startWebhookDeliveryWorker(intervalMs = 30_000): void {
  if (_sweepInterval) return; // already running
  _sweepInterval = setInterval(() => {
    processDueWebhookDeliveries()
      .then(() => reportJobRun('WebhookDeliveryQueue', true)) // #375
      .catch((err) => {
        reportJobRun('WebhookDeliveryQueue', false, err); // #375
        logger.error('[WebhookQueue] sweep error', toError(err));
      });
  }, intervalMs);
  logger.info(`[WebhookQueue] started, interval=${intervalMs}ms`);
}

export function stopWebhookDeliveryWorker(): void {
  if (_sweepInterval) {
    clearInterval(_sweepInterval);
    _sweepInterval = null;
  }
}
