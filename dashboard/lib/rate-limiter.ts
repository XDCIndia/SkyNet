/**
 * XDC SkyNet - Rate Limiter
 *
 * Uses Redis (fixed-window via INCR + EXPIRE) when REDIS_URL is configured
 * for cross-instance enforcement that survives process restarts.
 *
 * Falls back to an in-memory sliding-window store when Redis is unavailable,
 * preserving existing dev-mode behaviour (fix #287).
 */

// =============================================================================
// Types
// =============================================================================

export interface RateLimitConfig {
  windowMs: number;
  maxRequests: number;
}

export interface RateLimitResult {
  limited: boolean;
  remaining: number;
  resetAt: number;
  totalLimit: number;
  retryAfter?: number;
}

interface RateLimitEntry {
  requests: number[]; // Timestamps of requests in the current window
}

// =============================================================================
// Rate Limit Tiers Configuration
// =============================================================================

// Limits below were set in commit 1733203 ("increase rate limits 10x") — by feel,
// not measurement. #168 wires Prometheus observation via /api/internal/metrics.
// After ~7 days of production traffic, set each ceiling to `p99 × 1.5` from the
// `skynet_rate_limit_observed_requests_per_min` histogram and update this comment
// with the percentile + date so the next adjustment has a baseline.
export const RATE_LIMIT_TIERS = {
  // Public / unauthenticated requests — per IP
  public: {
    windowMs: 60_000,
    maxRequests: parseInt(process.env.RATE_LIMIT_PUBLIC || '600', 10),
  },
  // Authenticated (API-key) requests — per key
  authenticated: {
    windowMs: 60_000,
    maxRequests: parseInt(process.env.RATE_LIMIT_AUTHENTICATED || '1200', 10),
  },
  // Heartbeat — per node
  heartbeat: {
    windowMs: 60_000,
    maxRequests: parseInt(process.env.RATE_LIMIT_HEARTBEAT || '600', 10),
  },
  // Node identify (auto-registration / key recovery) — per IP. Each call
  // creates two DB rows and returns live credentials; under the generic
  // public tier one address could mint ~36k phantom active nodes per hour.
  identify: {
    windowMs: 60_000,
    maxRequests: parseInt(process.env.RATE_LIMIT_IDENTIFY || '10', 10),
  },
  // Inbound WS client messages (auth/subscribe/action frames) — per IP
  // (#503). Generous enough for reconnect + subscribe churn, tight enough to
  // blunt script floods against the standalone ws-server.
  wsMessage: {
    windowMs: 60_000,
    maxRequests: parseInt(process.env.WS_RATE_LIMIT_MESSAGES || '120', 10),
  },
} as const;

export type RateLimitTier = keyof typeof RATE_LIMIT_TIERS;

// =============================================================================
// In-Memory Store
// =============================================================================

// Map of key -> entry for rate limiting
const rateLimitStore = new Map<string, RateLimitEntry>();

// Track when we last cleaned up expired entries
let lastCleanupTime = Date.now();
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

// =============================================================================
// Cleanup Logic
// =============================================================================

/**
 * Clean up expired entries to prevent memory leaks
 * Runs every 5 minutes
 */
function maybeCleanup(): void {
  const now = Date.now();
  
  if (now - lastCleanupTime < CLEANUP_INTERVAL_MS) {
    return; // Not time yet
  }
  
  lastCleanupTime = now;
  
  // Remove entries with all requests outside the window
  Array.from(rateLimitStore.entries()).forEach(([key, entry]) => {
    const validRequests = entry.requests.filter(
      timestamp => now - timestamp < 60_000
    );
    
    if (validRequests.length === 0) {
      rateLimitStore.delete(key);
    } else {
      entry.requests = validRequests;
    }
  });
}

// =============================================================================
// Sliding Window Rate Limit Logic
// =============================================================================

/**
 * Check if a request should be rate limited using sliding window algorithm
 */
function checkSlidingWindow(
  key: string,
  config: RateLimitConfig
): RateLimitResult {
  const now = Date.now();
  const windowStart = now - config.windowMs;
  
  // Get or create entry
  let entry = rateLimitStore.get(key);
  
  if (!entry) {
    entry = { requests: [] };
    rateLimitStore.set(key, entry);
  }
  
  // Remove requests outside the current window (sliding window)
  entry.requests = entry.requests.filter(timestamp => timestamp > windowStart);
  
  // Check if limit exceeded
  if (entry.requests.length >= config.maxRequests) {
    // Find the oldest request to determine when the window will slide
    const oldestRequest = Math.min(...entry.requests);
    const retryAfter = Math.ceil((oldestRequest + config.windowMs - now) / 1000);
    const resetAt = oldestRequest + config.windowMs;
    
    return {
      limited: true,
      remaining: 0,
      resetAt,
      totalLimit: config.maxRequests,
      retryAfter: Math.max(1, retryAfter),
    };
  }
  
  // Add current request timestamp
  entry.requests.push(now);
  
  // Calculate reset time (when the oldest request will expire)
  const resetAt = entry.requests.length > 0 
    ? Math.min(...entry.requests) + config.windowMs 
    : now + config.windowMs;
  
  const remaining = config.maxRequests - entry.requests.length;
  
  return {
    limited: false,
    remaining,
    resetAt,
    totalLimit: config.maxRequests,
  };
}

// =============================================================================
// Bypass / Enablement (#182)
// =============================================================================

let prodBypassWarningEmitted = false;

/**
 * Whether rate limiting should run for this request.
 *
 * Rules:
 *  - `NODE_ENV === 'test'` → bypass automatically. Tests should not be
 *    rate-limited; this removes the per-test friction of setting env vars.
 *  - `ENABLE_RATE_LIMIT === 'false'` → explicit operator opt-out. Honored in
 *    every env. In production a one-time warning is logged so the disabled
 *    state is visible.
 *  - Otherwise → enabled (the safe default).
 *
 * Called from middleware on every API request. Cheap — env reads only, no I/O.
 */
export function isRateLimitingEnabled(): boolean {
  if (process.env.NODE_ENV === 'test') return false;

  if (process.env.ENABLE_RATE_LIMIT === 'false') {
    if (process.env.NODE_ENV === 'production' && !prodBypassWarningEmitted) {
      prodBypassWarningEmitted = true;
      // eslint-disable-next-line no-console
      console.warn(
        'RATE_LIMIT_DISABLED: ENABLE_RATE_LIMIT=false is set in production. ' +
        'API endpoints are unprotected from request floods. Unset this env var ' +
        'as soon as the operational reason no longer applies.'
      );
    }
    return false;
  }

  return true;
}

/** Test-only: reset the one-time prod warning latch between assertions. */
export function _resetBypassWarningLatchForTesting(): void {
  prodBypassWarningEmitted = false;
}

// =============================================================================
// Startup warnings (#287)
// =============================================================================

let redisWarningEmitted = false;

/**
 * Emit a one-time warning when running in production without Redis.
 * Called from middleware on each request (cheap — env read + boolean check).
 */
export function maybeWarnNoRedis(): void {
  if (redisWarningEmitted) return;
  if (process.env.NODE_ENV === 'production' && !process.env.REDIS_URL) {
    redisWarningEmitted = true;
    // eslint-disable-next-line no-console
    console.warn(
      'RATE_LIMIT_WARNING: NODE_ENV=production but REDIS_URL is not set. ' +
      'Rate limiting is in-memory only — counters reset on restart and are ' +
      'not shared across instances. Set REDIS_URL for cross-instance enforcement.'
    );
  }
}

let trustProxyHopsWarningEmitted = false;

/**
 * Emit a one-time warning when RATE_LIMIT_TRUST_PROXY_HOPS is not configured
 * (#1068).
 *
 * Deliberately NOT gated to `NODE_ENV === 'production'` the way
 * `maybeWarnNoRedis` is above: that warning covers a durability/scaling
 * concern that only matters once you're actually running production
 * traffic. This one covers a silent security-relevant default — an unset
 * hop count makes every `getClientIP()` call return the neutral
 * `UNTRUSTED_CLIENT_IP` sentinel, which collapses all rate limiting into one
 * shared bucket (a caller-induced DoS vector) and makes node identity
 * recovery (`/api/v1/nodes/identify`) permanently unable to verify the peer
 * IP. Staging, CI, and a fresh clone are exposed exactly as much as an
 * unconfigured production box, and the failure mode in each ("nodes can't
 * recover", "rate limits trip for everyone") doesn't point at a missing env
 * var — so this warns everywhere except unit tests (`NODE_ENV === 'test'`),
 * which routinely and intentionally exercise the unconfigured path.
 */
export function maybeWarnNoTrustedProxyHops(): void {
  if (trustProxyHopsWarningEmitted) return;
  if (process.env.NODE_ENV === 'test') return;
  if (getTrustedProxyHops() < 1) {
    trustProxyHopsWarningEmitted = true;
    // eslint-disable-next-line no-console
    console.warn(
      'RATE_LIMIT_WARNING: RATE_LIMIT_TRUST_PROXY_HOPS is not set (or is ' +
      '0/invalid). Client IPs cannot be read from request headers: rate ' +
      'limiting collapses into a single shared bucket for every caller, and ' +
      'node identity recovery (/api/v1/nodes/identify) cannot verify the ' +
      'peer IP and will treat every recovery attempt as unverifiable. If ' +
      'this process runs behind a reverse proxy that overwrites X-Real-IP ' +
      'with the true peer address (as production nginx does), set ' +
      'RATE_LIMIT_TRUST_PROXY_HOPS to the number of trusted hops. See ' +
      '.env.example and #1068.'
    );
  }
}

/** Test-only: reset the proxy-hops warning latch between assertions. */
export function _resetTrustProxyHopsWarningLatchForTesting(): void {
  trustProxyHopsWarningEmitted = false;
}

// =============================================================================
// Redis-backed fixed-window rate limiter (#287)
// =============================================================================

/**
 * Attempt a fixed-window rate-limit check against Redis.
 *
 * Uses INCR + EXPIRE (atomic for the first request in each window).
 * Returns null when Redis is not configured or unavailable so callers
 * can fall back to the in-memory implementation.
 *
 * Window size matches the tier's windowMs (converted to seconds).
 */
export async function checkRateLimitRedis(
  identifier: string,
  tier: RateLimitTier = 'public'
): Promise<RateLimitResult | null> {
  if (!process.env.REDIS_URL) return null;

  // Lazy import so ioredis is only loaded when Redis is actually configured.
  //
  // webpackIgnore (#347): this module is imported by the Edge middleware
  // (middleware.ts), and lib/redis.ts is a server-only module backed by
  // ioredis, which uses Node.js built-ins (node:diagnostics_channel, …) that
  // webpack cannot bundle for Edge/browser. Without webpackIgnore, webpack
  // traces this dynamic import and embeds a broken ioredis stub into the
  // Edge middleware bundle (and previously failed the whole build with
  // UnhandledSchemeError). With webpackIgnore the import is resolved by the
  // runtime module system instead: it succeeds under Node.js (route
  // handlers, workers, tests) and throws in the Edge runtime, where the
  // catch below falls back to the in-memory limiter as designed.
  let getRedis: typeof import('./redis').getRedis;
  let isRedisConnected: typeof import('./redis').isRedisConnected;
  try {
    ({ getRedis, isRedisConnected } = await import(
      /* webpackIgnore: true */ './redis'
    ));
  } catch {
    return null;
  }

  const client = getRedis();
  if (!client || !isRedisConnected()) return null;

  const config = RATE_LIMIT_TIERS[tier];
  const windowSeconds = Math.ceil(config.windowMs / 1000);
  const redisKey = `rl:${tier}:${identifier}`;

  try {
    // INCR is atomic; set TTL only when the key is new (first request in window)
    const count = await client.incr(redisKey);
    if (count === 1) {
      await client.expire(redisKey, windowSeconds);
    }

    const ttl = await client.ttl(redisKey);
    const resetAt = Date.now() + (ttl > 0 ? ttl * 1000 : config.windowMs);

    if (count > config.maxRequests) {
      return {
        limited: true,
        remaining: 0,
        resetAt,
        totalLimit: config.maxRequests,
        retryAfter: ttl > 0 ? ttl : 1,
      };
    }

    return {
      limited: false,
      remaining: config.maxRequests - count,
      resetAt,
      totalLimit: config.maxRequests,
    };
  } catch {
    // Redis error — fall through to in-memory
    return null;
  }
}

/** Test-only: reset the Redis warning latch between assertions. */
export function _resetRedisWarningLatchForTesting(): void {
  redisWarningEmitted = false;
}

// =============================================================================
// Observation Buffer (for #168 — data-driven rate limits)
// =============================================================================

export type IdentifierType = 'ip' | 'key' | 'node';

export interface ObservationBucket {
  tier: RateLimitTier;
  identifierType: IdentifierType;
  minute: number; // floor(timestamp / 60_000) — UTC minute bucket
  count: number;  // total decisions in this bucket
  limited: number; // subset of count that were rate-limited
}

const OBSERVATION_RETENTION_MINUTES = 10;
const observations = new Map<string, ObservationBucket>();

function identifierTypeOf(identifier: string): IdentifierType {
  if (identifier.startsWith('key:')) return 'key';
  if (identifier.startsWith('ip:')) return 'ip';
  // #1046: getHeartbeatIdentifier now always returns a 'key:'/'ip:'-prefixed
  // string (never a raw x-node-id), so this arm is unreached by real
  // callers. Kept as a safe catch-all — any future unprefixed identifier
  // still classifies as something rather than throwing.
  return 'node';
}

function recordObservation(
  tier: RateLimitTier,
  identifier: string,
  limited: boolean
): void {
  const identifierType = identifierTypeOf(identifier);
  const minute = Math.floor(Date.now() / 60_000);
  const key = `${tier}:${identifierType}:${minute}`;

  let bucket = observations.get(key);
  if (!bucket) {
    bucket = { tier, identifierType, minute, count: 0, limited: 0 };
    observations.set(key, bucket);
  }
  bucket.count++;
  if (limited) bucket.limited++;

  // Prune buckets older than retention window
  const cutoff = minute - OBSERVATION_RETENTION_MINUTES;
  observations.forEach((b, k) => {
    if (b.minute < cutoff) observations.delete(k);
  });
}

/**
 * Snapshot of rate-limit observations from the last 10 minutes.
 * Consumed by the Prometheus scrape endpoint to populate histograms.
 */
export function getRateLimitObservations(): ObservationBucket[] {
  return Array.from(observations.values());
}

/**
 * Test-only: wipe the observation buffer between assertions.
 */
export function _resetObservationsForTesting(): void {
  observations.clear();
}

// =============================================================================
// Main Rate Limit Function
// =============================================================================

/**
 * Check rate limit for a given identifier and tier
 */
export function checkRateLimit(
  identifier: string,
  tier: RateLimitTier = 'public'
): RateLimitResult {
  // Run cleanup periodically (every 5 minutes)
  maybeCleanup();

  const config = RATE_LIMIT_TIERS[tier];
  const key = `${tier}:${identifier}`;

  const result = checkSlidingWindow(key, config);
  recordObservation(tier, identifier, result.limited);
  return result;
}

// =============================================================================
// Rate Limit Headers
// =============================================================================

/**
 * Create rate limit headers for responses
 */
export function createRateLimitHeaders(result: RateLimitResult): Record<string, string> {
  const headers: Record<string, string> = {
    'X-RateLimit-Limit': String(result.totalLimit),
    'X-RateLimit-Remaining': String(result.remaining),
    'X-RateLimit-Reset': String(Math.ceil(result.resetAt / 1000)),
  };
  
  if (result.retryAfter) {
    headers['Retry-After'] = String(result.retryAfter);
  }
  
  return headers;
}

// =============================================================================
// IP/Key Extraction Helpers
// =============================================================================

/**
 * Number of trusted reverse-proxy hops in front of this process (#1046).
 *
 * `X-Real-IP` / `X-Forwarded-For` are attacker-controlled on any request
 * that does not actually pass through a proxy we control — a standard Fetch
 * API `Request` (what Next.js Route Handlers and middleware receive) has no
 * socket to fall back to (NextRequest dropped `.ip`/`.geo` in Next 15), so
 * the only way to know these headers mean anything is an explicit operator
 * opt-in. Defaults to `0` (untrusted) — a fresh clone, CI run, or a
 * deployment that is directly internet-reachable (no proxy in front) must
 * never honor client-supplied headers.
 *
 * Production (`skynet.xdcindia.com`, `net.xdc.network`, `xdc.openscan.ai`,
 * the internal `skynet-api.internal` vhost — see `/etc/nginx/sites-available/*`
 * and `deploy/nginx/`) runs exactly one nginx hop in front of port 3005, so
 * operators there should set `RATE_LIMIT_TRUST_PROXY_HOPS=1`. Values above 1
 * are supported for a future chained-proxy topology but are not exercised
 * against this deployment.
 */
function getTrustedProxyHops(): number {
  const raw = process.env.RATE_LIMIT_TRUST_PROXY_HOPS;
  if (!raw) return 0;
  const hops = parseInt(raw, 10);
  return Number.isFinite(hops) && hops > 0 ? hops : 0;
}

/**
 * Sentinel returned by `getClientIP()` when no trusted proxy hop is
 * configured at all (`RATE_LIMIT_TRUST_PROXY_HOPS` unset, `0`, or invalid) —
 * i.e. policy says the request's proxy headers must not be read in the
 * first place (#1068).
 *
 * This is a *configuration* fact ("we are not looking at the headers"), not
 * a *data* fact ("we looked and found nothing usable") — deliberately
 * distinct from `UNKNOWN_CLIENT_IP` below. Callers that need to tell "cannot
 * evaluate this check at all" apart from "evaluated it and it didn't match"
 * (e.g. the node-identity peer-IP binding in
 * `app/api/v1/nodes/identify/route.ts`, #534) must compare against this
 * constant rather than the literal string, and must not treat it the same
 * as a genuine mismatch.
 */
export const UNTRUSTED_CLIENT_IP = 'untrusted';

/**
 * Sentinel returned by `getClientIP()` when a trusted proxy IS configured
 * (hops >= 1) but this specific request did not carry a usable value —  no
 * `X-Real-IP` and an `X-Forwarded-For` shorter than the configured hop
 * count. Unlike `UNTRUSTED_CLIENT_IP`, this does not indicate a
 * configuration problem; it means a legitimately-configured deployment saw
 * one request that skipped the proxy or had a malformed header.
 */
export const UNKNOWN_CLIENT_IP = 'unknown';

/**
 * Get the client IP address from request headers.
 *
 * Trust only what a CONFIGURED, known-trusted reverse proxy sets (#1046,
 * hardening #533). Our nginx front sets `X-Real-IP: $remote_addr` (a full
 * overwrite of any client-supplied value, never an append) and APPENDS the
 * real peer it saw to `X-Forwarded-For` ($proxy_add_x_forwarded_for). If
 * `RATE_LIMIT_TRUST_PROXY_HOPS` is unset/0, neither header is read at all —
 * trusting them unconditionally let any caller mint a fresh rate-limit
 * bucket per request just by sending a fresh `X-Real-IP` (#1046) or the
 * first `X-Forwarded-For` entry (#533), and there is no way to independently
 * verify from a framework `Request` that a trusted proxy actually sits in
 * front. Every caller collapses into one shared `UNTRUSTED_CLIENT_IP` bucket
 * instead — safe (if coarse) rather than a total bypass. See
 * `maybeWarnNoTrustedProxyHops()` above: this silent collapse is exactly the
 * failure mode #1068 asks to stop being silent.
 *
 * When >=1 hop is configured: X-Real-IP wins if present (our proxy always
 * overwrites it, so it is authoritative regardless of hop count). Otherwise
 * X-Forwarded-For is read at the position `length - hops` from the left —
 * i.e. skip the `hops - 1` innermost entries (each trusted proxy's own
 * upstream-peer bookkeeping) and take the one the outermost trusted proxy
 * captured from `$remote_addr` — never the leftmost entry, which is always
 * attacker-controlled. Falls back to `UNKNOWN_CLIENT_IP` if the header has
 * fewer entries than the configured hop count (misconfiguration should not
 * silently trust an attacker-supplied entry).
 */
export function getClientIP(req: Request): string {
  const hops = getTrustedProxyHops();
  if (hops < 1) return UNTRUSTED_CLIENT_IP;

  const realIp = req.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;

  const forwarded = req.headers.get('x-forwarded-for');
  if (forwarded) {
    const parts = forwarded.split(',').map((p) => p.trim()).filter(Boolean);
    const idx = parts.length - hops;
    if (idx >= 0 && parts[idx]) return parts[idx];
  }
  return UNKNOWN_CLIENT_IP;
}

/**
 * Get rate limit identifier based on API key or IP
 */
export function getRateLimitIdentifier(
  req: Request,
  apiKey?: string | null
): string {
  if (apiKey) {
    // Use API key hash for identified users
    return `key:${hashString(apiKey)}`;
  }
  
  // Fall back to IP address
  return `ip:${getClientIP(req)}`;
}

/**
 * Simple string hash function (FNV-1a inspired)
 */
function hashString(str: string): string {
  let hash = 2166136261;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
  }
  return Math.abs(hash >>> 0).toString(36);
}

// =============================================================================
// Tier Determination
// =============================================================================

/**
 * Determine rate limit tier based on request path and authentication
 */
export function determineRateLimitTier(
  method: string,
  path: string,
  apiKey?: string | null
): RateLimitTier {
  // Heartbeat endpoint - 120 req/min per node
  if (path.includes('/nodes/heartbeat')) {
    return 'heartbeat';
  }

  // Node identify mints credentials + DB rows per call — tightest tier,
  // applied before the authenticated check (its callers are keyless by
  // design, and a leaked key shouldn't widen it either).
  if (path.includes('/nodes/identify')) {
    return 'identify';
  }
  
  // Authenticated requests - 600 req/min per key
  if (apiKey) {
    return 'authenticated';
  }
  
  // Public/unauthenticated - 60 req/min per IP
  return 'public';
}

/**
 * Extract the heartbeat rate-limit identifier (#1046).
 *
 * `x-node-id` is a self-asserted, unauthenticated header — a caller could
 * rotate it on every request and mint a fresh per-node heartbeat bucket,
 * defeating the tier entirely. It is therefore never used as bucket key
 * material (advisory only, e.g. for logging).
 *
 * Authenticated callers (a Bearer token was presented) are keyed on that
 * credential instead, matching `getRateLimitIdentifier`'s `authenticated`
 * tier: `skynet.api_keys` node-scoped keys are 1:1 with a node (verified:
 * all 4 live rows are node-scoped), so the hash of the key the caller must
 * actually possess is equivalent bucket-key material to the node identity
 * without adding a synchronous DB lookup to this hot, per-request path —
 * rotating `x-node-id` no longer has any effect because the header is never
 * read. A caller cannot widen their own limit by asserting a different
 * identity; they would need a different node's real credential.
 *
 * Unauthenticated callers fall back to IP-based limiting (subject to the
 * same trusted-proxy gating as `getClientIP`).
 */
export function getHeartbeatIdentifier(
  req: Request,
  apiKey?: string | null
): string {
  if (apiKey) {
    return `key:${hashString(apiKey)}`;
  }
  return `ip:${getClientIP(req)}`;
}

/**
 * Resolve the bucket identifier for a tier (R10 audit fix).
 * Identify callers are keyless by design — any Bearer value presented there
 * is unvalidated attacker input. Keying the identify bucket on it lets a
 * client mint a virgin bucket per request by rotating the header, defeating
 * the tier entirely; the identify tier is therefore always keyed on the
 * (proxy-verified) client IP.
 */
export function getIdentifierForTier(
  req: Request,
  tier: RateLimitTier,
  apiKey?: string | null
): string {
  if (tier === 'heartbeat') {
    return getHeartbeatIdentifier(req, apiKey);
  }
  if (tier === 'identify') {
    return `ip:${getClientIP(req)}`;
  }
  return getRateLimitIdentifier(req, apiKey);
}

/**
 * Buckets to charge for a request, in order (#1091).
 * Bearer values are unvalidated at the Edge, so a key bucket can never be the
 * only one charged: rotating the header would mint a virgin key bucket per
 * request. The per-IP public bucket is always charged first; the key bucket
 * only adds a second check on top of it, never replaces it.
 */
export function getRateLimitBuckets(
  req: Request,
  tier: RateLimitTier,
  apiKey?: string | null
): Array<{ identifier: string; tier: RateLimitTier }> {
  const primary = { identifier: getIdentifierForTier(req, tier, apiKey), tier };
  if (tier !== 'authenticated') return [primary];
  return [{ identifier: `ip:${getClientIP(req)}`, tier: 'public' }, primary];
}

// =============================================================================
// Stats (for monitoring/debugging)
// =============================================================================

export function getRateLimitStats(): {
  totalKeys: number;
  storeSize: number;
  lastCleanup: number;
} {
  return {
    totalKeys: rateLimitStore.size,
    storeSize: JSON.stringify(Array.from(rateLimitStore.entries())).length,
    lastCleanup: lastCleanupTime,
  };
}
