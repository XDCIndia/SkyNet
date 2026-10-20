/**
 * Outbound event subscriptions — Issue #755 (Notify-style).
 *
 * Users register a webhook URL plus a set of event-type patterns and optional
 * filters (severities / chainIds / nodeIds) in skynet.event_subscriptions
 * (migration 174). Producers call publishEvent(); matching subscriptions
 * receive an HMAC-SHA256-signed webhook through the durable retry queue
 * (lib/webhook-queue.ts, #727) — exponential backoff, delivery log, and
 * one-click replay are inherited from there.
 *
 * Event-type patterns:
 *   - exact:      "alert.fired"
 *   - wildcard:   "alert.*"  (one namespace segment)
 *   - everything: "*"
 *
 * Filters are AND-ed; an absent or empty dimension matches everything, and a
 * filter dimension never matches an event that lacks the attribute.
 */

import crypto from 'crypto';
import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { ValidationError } from '@/lib/errors';
import { webhookUrlValidationError } from '@/lib/public-host';
import { enqueueWebhookDelivery, processDeliveryById } from '@/lib/webhook-queue';

// ─────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────

export type EventSeverity = 'critical' | 'warning' | 'info';

export const EVENT_SEVERITIES: EventSeverity[] = ['critical', 'warning', 'info'];

/**
 * Event types currently published by SkyNet. Subscriptions may also use
 * wildcard patterns ("alert.*", "*") — see isValidEventTypePattern.
 */
export const KNOWN_EVENT_TYPES = [
  'alert.fired',
  'alert.resolved',
] as const;

export interface SubscriptionFilters {
  severities?: EventSeverity[];
  chainIds?: number[];
  nodeIds?: string[];
}

export interface EventSubscription {
  id: string;
  name: string;
  /** Present only when a secret is configured; the secret itself is masked. */
  hasSecret: boolean;
  eventTypes: string[];
  filters: SubscriptionFilters;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  lastMatchedAt: string | null;
  /** Delivery health (#1165); absent until migration 245 is applied. */
  consecutiveFailures?: number;
  lastError?: string | null;
  pausedAt?: string | null;
}

/** API read shape: subscription with the URL reduced to its host. */
export type MaskedSubscription = EventSubscription & { urlHost: string };

/** Internal row shape including the URL and plaintext signing secret. */
interface SubscriptionRow extends Omit<EventSubscription, 'hasSecret'> {
  url: string;
  secret: string | null;
}

/** One event published to the subscription bus. */
export interface SkyNetEvent {
  type: string;
  severity?: EventSeverity;
  chainId?: number;
  nodeId?: string;
  data?: Record<string, unknown>;
}

export interface CreateSubscriptionInput {
  name: string;
  url: string;
  eventTypes: string[];
  filters?: SubscriptionFilters;
  isActive?: boolean;
  /** Bring-your-own HMAC secret; one is generated when omitted. */
  secret?: string;
}

export interface UpdateSubscriptionInput {
  name?: string;
  url?: string;
  eventTypes?: string[];
  filters?: SubscriptionFilters;
  isActive?: boolean;
  /** Generate a fresh HMAC secret; returned once in the response. */
  rotateSecret?: boolean;
}

// ─────────────────────────────────────────────────────────────
// Pure helpers (unit-testable)
// ─────────────────────────────────────────────────────────────

/** Generate a new HMAC signing secret. Returned once; never logged. */
export function generateSecret(): string {
  return crypto.randomBytes(32).toString('hex');
}

/**
 * Write-time validation for an event-type pattern: "*", one wildcard
 * namespace ("alert.*"), or a dotted exact type ("alert.fired").
 */
export function isValidEventTypePattern(pattern: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('.*')) return /^[a-z0-9][a-z0-9_-]*$/.test(pattern.slice(0, -2));
  return /^[a-z0-9][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)+$/.test(pattern);
}

/** Does a subscription's pattern match a concrete event type? */
export function eventTypeMatches(pattern: string, type: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('.*')) return type.startsWith(pattern.slice(0, -1)); // keep the dot
  return pattern === type;
}

/**
 * Full subscription match: event-type patterns plus every filter dimension.
 * A set dimension requires the event to carry the attribute.
 */
export function matchesSubscription(
  sub: Pick<EventSubscription, 'eventTypes' | 'filters'>,
  event: SkyNetEvent
): boolean {
  if (!sub.eventTypes.some((p) => eventTypeMatches(p, event.type))) return false;

  const filters = sub.filters ?? {};
  if (filters.severities?.length) {
    if (!event.severity || !filters.severities.includes(event.severity)) return false;
  }
  if (filters.chainIds?.length) {
    if (event.chainId === undefined || !filters.chainIds.includes(event.chainId)) return false;
  }
  if (filters.nodeIds?.length) {
    if (!event.nodeId || !filters.nodeIds.includes(event.nodeId)) return false;
  }
  return true;
}

/**
 * Shared write-time guards for create/update routes: SSRF check on the
 * delivery URL (#460, same guard as alert webhook channels) and event-type
 * pattern syntax. Throws ValidationError (400) on rejection.
 */
export function assertSubscriptionInputValid(url: string, eventTypes: string[]): void {
  const reason = webhookUrlValidationError(url);
  if (reason) {
    throw new ValidationError(`Webhook URL rejected: ${reason}`, [
      { field: 'url', message: reason, code: 'custom' },
    ]);
  }
  const invalid = eventTypes.filter((p) => !isValidEventTypePattern(p));
  if (invalid.length > 0) {
    throw new ValidationError(`Invalid event type pattern(s): ${invalid.join(', ')}`, [
      { field: 'eventTypes', message: `invalid pattern(s): ${invalid.join(', ')}`, code: 'custom' },
    ]);
  }
}

// ─────────────────────────────────────────────────────────────
// Row mapping / masking
// ─────────────────────────────────────────────────────────────

function mapRow(row: any): SubscriptionRow {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    secret: row.secret ?? null,
    eventTypes: row.event_types ?? [],
    filters: row.filters ?? {},
    isActive: Boolean(row.is_active),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    lastMatchedAt: row.last_matched_at ? new Date(row.last_matched_at).toISOString() : null,
    consecutiveFailures: row.consecutive_failures != null ? Number(row.consecutive_failures) : undefined,
    lastError: row.last_error ?? null,
    pausedAt: row.paused_at ? new Date(row.paused_at).toISOString() : null,
  };
}

/**
 * Shape returned by API reads: the secret is reduced to a boolean and the URL
 * to its host — both are sensitive (bearer secret, delivery target), same
 * posture as alert channel masking (#180) and the delivery log (#727).
 */
export function maskSubscription(sub: SubscriptionRow): MaskedSubscription {
  let urlHost = '';
  try {
    urlHost = new URL(sub.url).host;
  } catch {
    urlHost = 'invalid-url';
  }
  const { secret, url, ...rest } = sub;
  return { ...rest, hasSecret: Boolean(secret), urlHost };
}

// ─────────────────────────────────────────────────────────────
// CRUD
// ─────────────────────────────────────────────────────────────

export async function createSubscription(
  input: CreateSubscriptionInput
): Promise<{ subscription: MaskedSubscription; secret: string }> {
  const secret = input.secret ?? generateSecret();
  const res = await query(
    `INSERT INTO skynet.event_subscriptions
       (name, url, secret, event_types, filters, is_active)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [
      input.name,
      input.url,
      secret,
      input.eventTypes,
      JSON.stringify(input.filters ?? {}),
      input.isActive ?? true,
    ]
  );
  return { subscription: maskSubscription(mapRow(res.rows[0])), secret };
}

export async function listSubscriptions(options: {
  isActive?: boolean;
} = {}): Promise<MaskedSubscription[]> {
  const conditions: string[] = [];
  const values: unknown[] = [];
  if (options.isActive !== undefined) {
    conditions.push(`is_active = $${values.length + 1}`);
    values.push(options.isActive);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const res = await query(
    `SELECT * FROM skynet.event_subscriptions ${where} ORDER BY created_at DESC`,
    values
  );
  return res.rows.map((row: any) => maskSubscription(mapRow(row)));
}

export async function getSubscription(id: string): Promise<SubscriptionRow | null> {
  const res = await query(`SELECT * FROM skynet.event_subscriptions WHERE id = $1`, [id]);
  return res.rows[0] ? mapRow(res.rows[0]) : null;
}

export async function updateSubscription(
  id: string,
  input: UpdateSubscriptionInput
): Promise<{ subscription: MaskedSubscription; rotatedSecret?: string } | null> {
  const fields: string[] = [];
  const values: unknown[] = [];
  const push = (clause: string, value: unknown) => {
    values.push(value);
    fields.push(`${clause} = $${values.length}`);
  };

  if (input.name !== undefined) push('name', input.name);
  if (input.url !== undefined) push('url', input.url);
  if (input.eventTypes !== undefined) push('event_types', input.eventTypes);
  if (input.filters !== undefined) push('filters', JSON.stringify(input.filters));
  if (input.isActive !== undefined) push('is_active', input.isActive);
  // Re-enabling a subscription is the operator's resume: clear any auto-pause (#1165).
  if (input.isActive === true) {
    fields.push(
      'consecutive_failures = 0',
      'last_error = NULL',
      'last_failure_at = NULL',
      'paused_at = NULL'
    );
  }

  let rotatedSecret: string | undefined;
  if (input.rotateSecret) {
    rotatedSecret = generateSecret();
    push('secret', rotatedSecret);
  }

  if (fields.length === 0) {
    const existing = await getSubscription(id);
    return existing ? { subscription: maskSubscription(existing) } : null;
  }

  fields.push('updated_at = NOW()');
  values.push(id);
  const res = await query(
    `UPDATE skynet.event_subscriptions SET ${fields.join(', ')}
      WHERE id = $${values.length}
      RETURNING *`,
    values
  );
  if (!res.rows[0]) return null;
  return { subscription: maskSubscription(mapRow(res.rows[0])), rotatedSecret };
}

export async function deleteSubscription(id: string): Promise<boolean> {
  const res = await query(
    `DELETE FROM skynet.event_subscriptions WHERE id = $1 RETURNING id`,
    [id]
  );
  return (res.rows.length ?? 0) > 0;
}

// ─────────────────────────────────────────────────────────────
// Publishing
// ─────────────────────────────────────────────────────────────

export interface PublishResult {
  matched: number;
  delivered: number;
  failed: number;
}

/**
 * Fan an event out to all matching active subscriptions. Each match is
 * enqueued into the durable webhook queue and attempted inline; remaining
 * retries are left to the WebhookDeliveryQueue sweeper.
 *
 * Never throws — event publication runs on alert/ingest hot paths and must
 * not break them. When the table is unavailable (migration 174 not applied)
 * it returns zeros quietly.
 */
export async function publishEvent(event: SkyNetEvent): Promise<PublishResult> {
  const result: PublishResult = { matched: 0, delivered: 0, failed: 0 };

  let rows: any[];
  try {
    const res = await query(
      `SELECT * FROM skynet.event_subscriptions WHERE is_active = TRUE`
    );
    // #1165: auto-paused subscriptions are skipped until an operator resumes them.
    rows = res.rows.filter((r: any) => !r.paused_at);
  } catch (err) {
    logger.warn('[EventSubscriptions] failed to load subscriptions (migration 174 applied?)', {
      message: err instanceof Error ? err.message : String(err),
    });
    return result;
  }

  const timestamp = new Date().toISOString();

  for (const raw of rows) {
    const sub = mapRow(raw);
    if (!matchesSubscription(sub, event)) continue;
    result.matched++;

    const payload = {
      id: crypto.randomUUID(),
      type: event.type,
      timestamp,
      ...(event.severity !== undefined && { severity: event.severity }),
      ...(event.chainId !== undefined && { chainId: event.chainId }),
      ...(event.nodeId !== undefined && { nodeId: event.nodeId }),
      data: event.data ?? {},
      subscription: { id: sub.id, name: sub.name },
    };

    try {
      const deliveryId = await enqueueWebhookDelivery({
        subscriptionId: sub.id,
        url: sub.url,
        payload,
        secret: sub.secret ?? undefined,
      });
      if (deliveryId) {
        const outcome = await processDeliveryById(deliveryId);
        if (outcome === 'delivered') result.delivered++;
        else result.failed++;
      }
      await query(
        `UPDATE skynet.event_subscriptions SET last_matched_at = NOW() WHERE id = $1`,
        [sub.id]
      );
    } catch (err) {
      result.failed++;
      logger.error('[EventSubscriptions] delivery enqueue failed', err as Error, {
        subscriptionId: sub.id,
        eventType: event.type,
      });
    }
  }

  return result;
}
