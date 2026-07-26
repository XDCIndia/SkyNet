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
  return 'node'; // heartbeat tier uses raw node-id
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
 * Get the client IP address from request headers.
 *
 * Trust only what OUR reverse proxy sets (#533): nginx sets
 * `X-Real-IP: $remote_addr` (the true peer) and APPENDS the real peer to
 * `X-Forwarded-For` ($proxy_add_x_forwarded_for). The FIRST XFF entry is
 * client-controlled — trusting it let any caller mint a fresh rate-limit
 * bucket per request by sending `X-Forwarded-For: <random>`.
 *
 * Order: X-Real-IP (proxy-set) → LAST XFF entry (the one our proxy appended)
 * → 'unknown'. Without our proxy in front there is no trustworthy source in
 * a framework Request, so direct deployments still get a single bucket.
 */
export function getClientIP(req: Request): string {
  const realIp = req.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;
  const forwarded = req.headers.get('x-forwarded-for');
  const last = forwarded?.split(',').pop()?.trim();
  return last || 'unknown';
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
 * Extract node ID from request for heartbeat rate limiting
 * For heartbeat endpoints, we rate limit per node, not per IP
 */
export function getHeartbeatIdentifier(req: Request): string | null {
  // Try to get node ID from headers first
  const nodeIdHeader = req.headers.get('x-node-id');
  if (nodeIdHeader) {
    return nodeIdHeader;
  }
  
  // Fall back to IP if no node ID available
  return getClientIP(req);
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
    return getHeartbeatIdentifier(req) || getClientIP(req);
  }
  if (tier === 'identify') {
    return `ip:${getClientIP(req)}`;
  }
  return getRateLimitIdentifier(req, apiKey);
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
