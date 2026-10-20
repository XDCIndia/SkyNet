/**
 * One-click unsubscribe for operator report emails (#1168).
 *
 * The link carries a signed capability token: "<subscriptionId>.<hmac>". The
 * HMAC (SHA-256, key REPORT_UNSUBSCRIBE_SECRET, domain-separated) binds the
 * token to exactly one operator_report_subscriptions row, so it can disable
 * that subscription and nothing else, and it is stateless -- nothing secret is
 * stored (the issue's "store only a hash" goal, without a per-send token
 * rotation problem).
 *
 * Without REPORT_UNSUBSCRIBE_SECRET or a public base URL there is no link
 * (signing returns null) and the email is sent without one rather than with a
 * broken or guessable one.
 */

import crypto from 'crypto';
import { getPublicBaseUrl } from '@/lib/app-url';

const TOKEN_RE = /^(\d{1,12})\.([A-Za-z0-9_-]{43})$/;

function mac(secret: string, subscriptionId: number): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`operator-report-unsubscribe:${subscriptionId}`)
    .digest('base64url');
}

export function signUnsubscribeToken(subscriptionId: number): string | null {
  const secret = process.env.REPORT_UNSUBSCRIBE_SECRET;
  if (!secret || !Number.isSafeInteger(subscriptionId) || subscriptionId <= 0) return null;
  return `${subscriptionId}.${mac(secret, subscriptionId)}`;
}

/** Subscription id the token was issued for, or null for any invalid token. */
export function verifyUnsubscribeToken(token: string): number | null {
  const secret = process.env.REPORT_UNSUBSCRIBE_SECRET;
  const m = secret ? TOKEN_RE.exec(token) : null;
  if (!secret || !m) return null;
  const id = Number(m[1]);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const expected = Buffer.from(mac(secret, id));
  const given = Buffer.from(m[2] ?? '');
  return given.length === expected.length && crypto.timingSafeEqual(given, expected) ? id : null;
}

/** Absolute confirm-page URL for the email, or null when no link can be built. */
export function buildUnsubscribeUrl(subscriptionId: number): string | null {
  const token = signUnsubscribeToken(subscriptionId);
  const base = getPublicBaseUrl();
  if (!token || !base) return null;
  return `${base}/api/v1/reports/unsubscribe?token=${encodeURIComponent(token)}`;
}
