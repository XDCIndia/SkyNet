/**
 * Circuit breakers for outbound third-party integrations (#810).
 *
 * Before this, only the database had a circuit breaker
 * (lib/db/resilient-client.ts, via getCircuitBreaker('database', ...)).
 * Outbound Telegram, SMTP and per-node JSON-RPC calls had per-call timeouts
 * but nothing that short-circuits after repeated failures — a hanging or
 * down third party got retried in full on every single call, which is worst
 * exactly during a fleet-wide incident when alert volume spikes.
 *
 * This module centralises the tuned config per integration so every call
 * site shares one breaker instance per name (getCircuitBreaker() is a
 * process-wide singleton keyed by name) instead of each file inventing its
 * own thresholds that could drift out of sync.
 *
 * Telegram and SMTP are shared, low-cardinality dependencies: one breaker
 * covers every call site (multiple modules send Telegram messages) so a
 * real outage trips protection for the whole app at once, and we tolerate a
 * few isolated failures before opening since a blip there affects every
 * pending alert. Per-node RPC collection is the opposite — high
 * cardinality, one breaker per node host — so a single dead node opens
 * quickly and recovers quickly without ever affecting any other node.
 */

import { getCircuitBreaker, CircuitBreaker } from './circuit-breaker';

/** Shared breaker for all outbound Telegram Bot API sends. */
export function getTelegramBreaker(): CircuitBreaker {
  return getCircuitBreaker('telegram', {
    failureThreshold: 5,
    resetTimeoutMs: 60_000,
    halfOpenMaxCalls: 1,
    successThreshold: 1,
  });
}

/** Shared breaker for all outbound SMTP sends. */
export function getSmtpBreaker(): CircuitBreaker {
  return getCircuitBreaker('smtp', {
    failureThreshold: 5,
    resetTimeoutMs: 60_000,
    halfOpenMaxCalls: 1,
    successThreshold: 1,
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
