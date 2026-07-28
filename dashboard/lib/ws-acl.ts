/**
 * Per-key WebSocket channel ACL + connection/message abuse controls (#503).
 *
 * The standalone ws-server.ts self-executes main() and can never be imported
 * by tests, so every decision it makes about WHO may see WHICH channel lives
 * here as pure, unit-testable functions:
 *
 *  - resolveAllowedChannels — channel set for a principal (anonymous / master
 *    env key / DB api key with a ws_channels ACL).
 *  - evaluateApiKeyRow — whether a skynet.api_keys row grants WS access at
 *    all (needs `ws:read`/`*` permission AND a non-empty ws_channels ACL).
 *  - partitionSubscribe — split a subscribe request into granted/denied.
 *  - WsConnectionTracker — per-IP concurrent connection cap.
 *  - checkWsMessageRate — per-IP inbound message rate limit (reuses the
 *    shared sliding-window limiter in lib/rate-limiter.ts, `wsMessage` tier).
 */

import { checkRateLimit, type RateLimitResult } from './rate-limiter';

// Keep in sync with the channel sets in ws-server.ts — that file builds its
// Sets from these arrays (single source of truth lives here).
// #824: 'consensus' (#427 war room) is public — /api/v1/consensus/war-room is
// already unauthenticated (security: []), so gating the WS channel while the
// HTTP route serves the same data publicly protects nothing.
export const WS_PUBLIC_CHANNELS = ['nodes', 'blocks', 'consensus'] as const;
export const WS_PRIVATE_CHANNELS = ['metrics', 'incidents', 'peers', 'health'] as const;
export const WS_ALL_CHANNELS: readonly string[] = [...WS_PUBLIC_CHANNELS, ...WS_PRIVATE_CHANNELS];

const KNOWN_CHANNELS = new Set<string>(WS_ALL_CHANNELS);

export function isKnownChannel(channel: string): boolean {
  return KNOWN_CHANNELS.has(channel);
}

// =============================================================================
// Principals → allowed channels
// =============================================================================

export type WsPrincipalKind = 'anonymous' | 'master' | 'api_key';

export interface WsPrincipal {
  kind: WsPrincipalKind;
  /**
   * DB key's skynet.api_keys.ws_channels ACL. Only meaningful for
   * kind === 'api_key'; master keys are unrestricted by definition and
   * anonymous sockets are confined to the public stats channels.
   */
  wsChannels?: string[] | null;
}

/**
 * Channel set a principal may subscribe to / receive. Unknown channel names
 * in a DB ACL are dropped here so a typo'd migration row can never widen
 * access beyond the channels the server actually broadcasts.
 */
export function resolveAllowedChannels(principal: WsPrincipal): Set<string> {
  switch (principal.kind) {
    case 'master':
      return new Set<string>(WS_ALL_CHANNELS);
    case 'anonymous':
      return new Set<string>(WS_PUBLIC_CHANNELS);
    case 'api_key': {
      const allowed = new Set<string>();
      for (const channel of principal.wsChannels ?? []) {
        if (KNOWN_CHANNELS.has(channel)) allowed.add(channel);
      }
      return allowed;
    }
  }
}

// =============================================================================
// DB api-key evaluation
// =============================================================================

export interface ApiKeyRow {
  permissions: string[] | null;
  ws_channels: string[] | null;
}

export type WsKeyVerdict =
  | { ok: true; allowedChannels: Set<string> }
  | { ok: false; reason: 'missing_ws_read' | 'no_channels' };

/**
 * Decide whether a skynet.api_keys row may authenticate to the WS feed.
 * Mirrors lib/auth.ts REST scoping: the key needs `*` or the `ws:read`
 * permission, plus a non-empty ws_channels ACL (NULL/empty = no WS access,
 * per migration 109). Failure reasons are for server logs only — clients get
 * a generic "Invalid token" so they cannot probe which condition failed.
 */
export function evaluateApiKeyRow(row: ApiKeyRow): WsKeyVerdict {
  const permissions = row.permissions ?? [];
  if (!permissions.includes('*') && !permissions.includes('ws:read')) {
    return { ok: false, reason: 'missing_ws_read' };
  }
  const allowedChannels = resolveAllowedChannels({
    kind: 'api_key',
    wsChannels: row.ws_channels,
  });
  if (allowedChannels.size === 0) {
    return { ok: false, reason: 'no_channels' };
  }
  return { ok: true, allowedChannels };
}

// =============================================================================
// Subscribe partitioning
// =============================================================================

export interface SubscribePartition {
  granted: string[];
  denied: string[];
}

/**
 * Split requested channels into granted (known AND in the caller's ACL) and
 * denied (unknown names or outside the ACL). `'all'` expands to the caller's
 * allowed set — it can never widen access, so restricted keys get exactly
 * their ACL and nothing more.
 */
export function partitionSubscribe(
  allowed: Set<string>,
  requested: string[]
): SubscribePartition {
  const granted = new Set<string>();
  const denied = new Set<string>();
  for (const channel of requested) {
    if (channel === 'all') {
      for (const ch of allowed) granted.add(ch);
      continue;
    }
    if (KNOWN_CHANNELS.has(channel) && allowed.has(channel)) {
      granted.add(channel);
    } else {
      denied.add(channel);
    }
  }
  return { granted: Array.from(granted), denied: Array.from(denied) };
}

// =============================================================================
// Per-IP concurrent connection cap
// =============================================================================

/**
 * Concurrent-connection gauge keyed by (proxy-verified) client IP. The global
 * WS_MAX_CONNECTIONS cap in ws-server.ts bounds total load; this bounds any
 * single source so one abusive IP cannot consume the whole pool.
 */
export class WsConnectionTracker {
  private counts = new Map<string, number>();

  constructor(private readonly maxPerIp: number) {}

  /** Reserve a slot; false when the IP is already at the cap. */
  tryAcquire(ip: string): boolean {
    const current = this.counts.get(ip) ?? 0;
    if (current >= this.maxPerIp) return false;
    this.counts.set(ip, current + 1);
    return true;
  }

  /** Free a slot previously reserved with tryAcquire. */
  release(ip: string): void {
    const current = this.counts.get(ip) ?? 0;
    if (current <= 1) this.counts.delete(ip);
    else this.counts.set(ip, current - 1);
  }

  count(ip: string): number {
    return this.counts.get(ip) ?? 0;
  }
}

// =============================================================================
// Per-IP inbound message rate limit
// =============================================================================

/**
 * Sliding-window check for inbound client messages (auth/subscribe/action
 * frames), keyed on the proxy-verified IP. Reuses the shared in-memory
 * limiter so the WS server enforces the same `wsMessage` tier semantics as
 * the HTTP tiers in lib/rate-limiter.ts.
 */
export function checkWsMessageRate(ip: string): RateLimitResult {
  // `ip:` prefix so the observation buffer classifies the identifier
  // correctly (see identifierTypeOf in lib/rate-limiter.ts).
  return checkRateLimit(`ip:${ip}`, 'wsMessage');
}
