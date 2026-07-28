/**
 * Circuit breakers for outbound third-party integrations (#810, plus a
 * post-merge fix for the defects that shipped with it).
 *
 * Before #810, only the database had a circuit breaker
 * (lib/db/resilient-client.ts, via getCircuitBreaker('database', ...)).
 * Outbound Telegram, SMTP and per-node JSON-RPC calls had per-call timeouts
 * but nothing that short-circuits after repeated failures — a hanging or
 * down third party got retried in full on every single call, which is worst
 * exactly during a fleet-wide incident when alert volume spikes.
 *
 * This module centralises the tuned config per integration so every call
 * site shares breaker instances (getCircuitBreaker() is a process-wide
 * singleton keyed by name) instead of each file inventing its own
 * thresholds that could drift out of sync.
 *
 * --- Post-merge fix ---
 *
 * #810 originally keyed Telegram and SMTP as ONE shared breaker per
 * integration ('telegram' / 'smtp'), on the theory that they're low-
 * cardinality dependencies where one outage should protect the whole app.
 * Two production incidents proved that wrong:
 *
 *   1. Two `alert_channels` rows point at Telegram groups the bot was
 *      removed from -> permanent HTTP 403. Every call to that destination
 *      counted as a breaker failure, and because the breaker was global,
 *      the 403s from the *dead* channel eventually tripped delivery to
 *      every *healthy* channel too — including the on-call chat that was
 *      never broken. deliverAlert() iterates channels in table order, so if
 *      the dead one sorts first, the single half-open probe permitted every
 *      60s always lands on the dead channel, and the breaker can never
 *      recover for anyone.
 *   2. Telegram 429 (rate limit — "back off 1s") was counted as a breaker
 *      failure. Five 429s during a fleet-wide incident (exactly when alert
 *      volume spikes) trips 60s of total Telegram suppression app-wide, at
 *      the worst possible time.
 *
 * Fix, two parts:
 *   - Key Telegram/SMTP breakers PER DESTINATION (bot token + chat id; SMTP
 *     host + account + recipient) instead of one global name, so one dead
 *     destination can never mute another. getCircuitBreaker() already keys
 *     its singleton map by name — giving it a destination-qualified name is
 *     sufficient, no change to circuit-breaker.ts's storage was needed.
 *   - Classify failures via CircuitBreakerConfig.isFailure (see
 *     circuit-breaker.ts): only network errors, timeouts, and 5xx trip the
 *     breaker. A 4xx (403 wrong chat, 400 bad request) is a permanent
 *     per-destination problem, not evidence the *service* is down, and a
 *     429 is backpressure, not failure — neither should count.
 *
 * Per-destination keying does mean a badly-configured destination (wrong
 * chat id, bad recipient) opens its OWN breaker forever once it accumulates
 * 5 non-network/5xx... except those now never count per the classifier
 * above, so a permanently-403ing channel simply never trips at all — every
 * call still attempts delivery and fails fast on the HTTP response, it just
 * never gets short-circuited into "breaker OPEN, don't even try". That is
 * intentional: a permanent per-destination misconfiguration is an operator
 * problem (fix the channel), not a transient-outage problem the breaker
 * exists to protect against.
 */

import { createHash } from 'crypto';
import { getCircuitBreaker, CircuitBreaker } from './circuit-breaker';

/**
 * Thrown by outbound senders to mark a failure as a permanent, per-
 * destination problem (HTTP 4xx other than 429; an SMTP 5xx permanent
 * bounce) rather than the remote service being unhealthy. Never counted
 * against an outbound circuit breaker — see isCountableOutboundFailure().
 */
export class PermanentDestinationError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = 'PermanentDestinationError';
  }
}

/**
 * Thrown by outbound senders to mark a failure as rate-limit backpressure
 * (HTTP 429) rather than an outage. Never counted against an outbound
 * circuit breaker — the fix is to slow down, not to short-circuit every
 * other destination sharing the process.
 */
export class RateLimitedError extends Error {
  constructor(message: string, public readonly retryAfterSeconds?: number) {
    super(message);
    this.name = 'RateLimitedError';
  }
}

/**
 * Only network errors, connection timeouts, and 5xx/unknown failures should
 * trip an outbound breaker. Permanent per-destination errors and rate-limit
 * backpressure are real failures the caller must still handle (the error
 * still propagates — see CircuitBreaker.execute), they just aren't evidence
 * that the *dependency* is down, so they must not open a breaker that other,
 * healthy destinations rely on.
 */
function isCountableOutboundFailure(err: unknown): boolean {
  if (err instanceof PermanentDestinationError) return false;
  if (err instanceof RateLimitedError) return false;
  return true;
}

/**
 * Stable, opaque per-destination key. Hashed (rather than used raw) so a bot
 * token never ends up verbatim in breaker names, logs, or getAllCircuitBreakerMetrics() output.
 */
function destinationKey(...parts: Array<string | undefined>): string {
  const raw = parts.filter((p): p is string => !!p).join(' ');
  return createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

/**
 * Per-destination breaker for outbound Telegram Bot API sends, keyed by
 * (botToken, chatId) — see module doc for why this is no longer one global
 * 'telegram' breaker. Same call site still shares an instance across
 * repeated sends to the same chat (getCircuitBreaker() singleton semantics).
 */
export function getTelegramBreaker(botToken: string, chatId: string): CircuitBreaker {
  return getCircuitBreaker(`telegram:${destinationKey(botToken, chatId)}`, {
    failureThreshold: 5,
    resetTimeoutMs: 60_000,
    halfOpenMaxCalls: 1,
    successThreshold: 1,
    isFailure: isCountableOutboundFailure,
  });
}

/**
 * Per-destination breaker for outbound SMTP sends, keyed by (host, account,
 * recipient) — a permanently-bouncing recipient must not mute delivery to
 * everyone else on the same SMTP account, mirroring the Telegram fix above.
 */
export function getSmtpBreaker(host: string, user: string, to?: string): CircuitBreaker {
  return getCircuitBreaker(`smtp:${destinationKey(host, user, to)}`, {
    failureThreshold: 5,
    resetTimeoutMs: 60_000,
    halfOpenMaxCalls: 1,
    successThreshold: 1,
    isFailure: isCountableOutboundFailure,
  });
}

/**
 * One independent breaker per node RPC host. `hostKey` should be the
 * normalized endpoint URL (or another stable per-node identifier) — a dead
 * node must never throttle collection for the rest of the fleet, so each
 * gets its own state instead of sharing one global breaker.
 */
export function getNodeRpcBreaker(hostKey: string): CircuitBreaker {
  return getCircuitBreaker(`rpc:${hostKey}`, {
    failureThreshold: 3,
    resetTimeoutMs: 15_000,
    halfOpenMaxCalls: 1,
    successThreshold: 1,
  });
}
