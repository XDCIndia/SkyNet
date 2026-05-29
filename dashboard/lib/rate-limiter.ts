/**
 * XDC SkyNet - Pure TypeScript In-Memory Rate Limiter
 * Sliding window rate limiting without external dependencies
 * Compatible with Edge Runtime (no Node.js-only modules)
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
 * Get the client IP address from request headers
 */
export function getClientIP(req: Request): string {
  const forwarded = req.headers.get('x-forwarded-for');
  const realIp = req.headers.get('x-real-ip');
  const ip = forwarded?.split(',')[0]?.trim() || realIp || 'unknown';
  return ip;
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

// Stub exports for gateway route compatibility
export class RateLimitError extends Error {
  constructor(message: string = 'Rate limit exceeded') {
    super(message);
    this.name = 'RateLimitError';
  }
}

export async function rateLimitRequest(_request: Request, _userId?: string): Promise<void> {
  // No-op stub — real rate limiting handled by proxy layer
}
