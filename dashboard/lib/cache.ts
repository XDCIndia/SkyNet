/**
 * Issue #18 — In-Memory TTL Cache
 *
 * Simple Map-based cache to reduce DB load.
 * No Redis required. Falls back transparently if Redis is unavailable.
 *
 * TTLs:
 *   - Node list: 30s
 *   - Single node: 5s
 *   - Fleet status: 5s
 *   - Metrics: 30s
 */

import { logger } from '@/lib/logger';

// ──────────────────────────────────────────────────────────────
// In-Memory Cache (always available, zero dependencies)
// ──────────────────────────────────────────────────────────────

interface MemCacheEntry<T = unknown> {
  value: T;
  expiresAt: number;
}

/**
 * Issue #984 — hard cap on live entries.
 *
 * The 60s TTL-based prune below only reclaims a key *after* it expires; it
 * does nothing to stop a burst of distinct keys from growing the map in
 * between prune cycles. Several call sites key this cache with values that
 * have no small fixed cardinality of their own — e.g.
 * app/api/v1/stats/xdpos-panel's `chainId` query param (any integer,
 * `lib/chains.ts`'s `getChainConfig` falls back to a synthetic config for
 * unregistered ids rather than rejecting them) and
 * `lib/sealing-accountability.ts`'s per-epoch key (any epoch up to current
 * chain height). A caller hitting either with many distinct values inside
 * one TTL window grows the map with no ceiling. The cap has to be enforced
 * here, not by trusting every caller to bound its own key space.
 *
 * Derived from what today's call sites actually need to keep warm at once,
 * not a round number:
 *   - app/api/v1/consensus/signing-grid: up to MAX_BLOCKS (500) distinct
 *     block-window keys (`skynet:signing-grid:<count>`).
 *   - app/api/v1/consensus/sealing-accountability: MAX_EPOCHS_BACK (100)
 *     epochs kept warm for the default "recent" view
 *     (`skynet:sealing:<epoch>`).
 *   - the remaining call sites (xdpos-panel's 4 sub-keys, clients/diversity,
 *     fleet/status, gas/oracle, network/benchmarks, network/upgrades,
 *     observed-chain-activity, xdpos-rpc) are each keyed by a small number
 *     of real chains/networks in normal operation — 200 is generous
 *     headroom across all of them combined.
 * Total: 500 + 100 + 200 = 800. Legitimate traffic across every known call
 * site fits comfortably under this; a caller supplying many distinct
 * chainId/epoch/etc. values gets the oldest entry evicted instead of
 * growing the map further. An eviction is just an early, synthetic cache
 * miss (see memGet/withCacheMem below) — it never surfaces as an error, and
 * the caller's existing miss-path fetch behavior is unchanged.
 */
export const MAX_MEM_ENTRIES = 800;

const memStore = new Map<string, MemCacheEntry>();

/** Re-insert `key` so it becomes the most-recently-used for eviction order. */
function touchLru(key: string, entry: MemCacheEntry): void {
  memStore.delete(key);
  memStore.set(key, entry);
}

/** In-memory TTL cache — get a value or undefined if missing/expired */
export function memGet<T>(key: string): T | undefined {
  const entry = memStore.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    memStore.delete(key);
    return undefined;
  }
  touchLru(key, entry);
  return entry.value as T;
}

/** In-memory TTL cache — set a value with TTL in seconds */
export function memSet<T>(key: string, value: T, ttlSeconds: number): void {
  // Delete-then-set (rather than a bare overwrite) so an updated key also
  // moves to the most-recently-used end — Map iteration order is insertion
  // order, and a plain re-set of an existing key does NOT move it.
  memStore.delete(key);
  memStore.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });

  // Evict oldest entries (Map preserves insertion/access order via
  // touchLru) until back under the cap. A cache miss is always a safe
  // outcome for every caller of this module (see module doc above), so
  // evicting the least-recently-used entry never breaks correctness — it
  // just costs the next lookup a real fetch instead of a cache hit.
  while (memStore.size > MAX_MEM_ENTRIES) {
    const oldestKey = memStore.keys().next().value;
    if (oldestKey === undefined) break;
    memStore.delete(oldestKey);
  }
}

/** In-memory TTL cache — delete a key */
export function memDel(key: string): void {
  memStore.delete(key);
}

/** In-memory TTL cache — delete all keys matching a prefix */
export function memDelPrefix(prefix: string): void {
  for (const key of memStore.keys()) {
    if (key.startsWith(prefix)) memStore.delete(key);
  }
}

/** Test-only: current entry count, to assert the cap holds under load. */
export function _memStoreSizeForTesting(): number {
  return memStore.size;
}

/** Test-only: clear both maps between test cases. */
export function _resetMemStoreForTesting(): void {
  memStore.clear();
  inFlightMap.clear();
}

/**
 * getMemCached — Fetch from in-memory cache or call fetcher and cache result.
 * Drop-in replacement for getCached() when Redis is not available.
 *
 * @example
 * const nodes = await getMemCached('skynet:nodes', () => db.query(...), 30);
 */
export async function getMemCached<T>(
  key: string,
  fetcher: () => Promise<T>,
  ttlSeconds: number
): Promise<T> {
  const cached = memGet<T>(key);
  if (cached !== undefined) return cached;

  const fresh = await fetcher();
  memSet(key, fresh, ttlSeconds);
  return fresh;
}

// Prune expired entries periodically to prevent memory leaks
if (typeof setInterval !== 'undefined') {
  const pruneTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of memStore.entries()) {
      if (now > entry.expiresAt) memStore.delete(key);
    }
  }, 60_000);
  // #460 — the prune timer must not keep the Node process alive on its own
  // (blocks clean shutdown / keeps test runners hanging).
  pruneTimer.unref?.();
}

// ──────────────────────────────────────────────────────────────
// In-Flight Dedup — Sprint 6 #298 pattern
// Prevents cache stampede: if a fetch is already in-flight for a
// key, all subsequent callers wait on the same Promise.
// ──────────────────────────────────────────────────────────────
const inFlightMap = new Map<string, Promise<unknown>>();

/**
 * withCacheMem — in-memory TTL cache with in-flight dedup.
 *
 * Use this for high-traffic endpoints where stampede is a concern.
 * TTL is in milliseconds (unlike memGet/memSet which use seconds).
 *
 * @param key    - Cache key
 * @param ttlMs  - TTL in milliseconds
 * @param fetcher - Async function to fetch fresh data
 */
export async function withCacheMem<T>(
  key: string,
  ttlMs: number,
  fetcher: () => Promise<T>
): Promise<T> {
  // 1. Cache hit — return immediately
  const ttlSeconds = ttlMs / 1000;
  const cached = memGet<T>(key);
  if (cached !== undefined) return cached;

  // 2. In-flight dedup — reuse existing Promise
  if (inFlightMap.has(key)) {
    return inFlightMap.get(key) as Promise<T>;
  }

  // 3. Start new fetch; register as in-flight
  const promise = fetcher()
    .then((result) => {
      memSet(key, result, ttlSeconds);
      return result;
    })
    .finally(() => {
      inFlightMap.delete(key);
    });

  inFlightMap.set(key, promise as Promise<unknown>);
  return promise;
}

import Redis from 'ioredis';

// Redis client singleton
let redis: Redis | null = null;

export function getRedisClient(): Redis {
  if (!redis) {
    const redisUrl = process.env.REDIS_URL || 'redis://localhost:6379';
    
    redis = new Redis(redisUrl, {
      retryStrategy: (times) => {
        const delay = Math.min(times * 50, 2000);
        return delay;
      },
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
    });

    redis.on('error', (err) => {
      // Issue #984: was console.error — invisible to the structured JSON
      // logs the rest of the app is monitored through (lib/logger.ts emits
      // JSON in production; a bare console.error line doesn't match what
      // log-based alerting parses for). This fires on every connection
      // hiccup, so getRedisClient()'s callers already treat Redis failure
      // as recoverable (fall through to source) — this is observability
      // only, not a behavior change.
      logger.error('Cache: Redis client error', err instanceof Error ? err : new Error(String(err)));
    });

    redis.on('connect', () => {
      logger.info('Cache: Redis connected');
    });
  }

  return redis;
}

// Cache configuration
const DEFAULT_TTL = 300; // 5 minutes

interface CacheConfig {
  ttl?: number;
  key?: string;
}

/**
 * Get cached data or fetch from source
 */
export async function getCached<T>(
  key: string,
  fetcher: () => Promise<T>,
  ttl: number = DEFAULT_TTL
): Promise<T> {
  try {
    const client = getRedisClient();
    const cached = await client.get(key);

    if (cached) {
      return JSON.parse(cached);
    }
  } catch (error) {
    // Issue #984: was a bare console.warn — a real fetch still runs below
    // (semantics unchanged), but the failure itself was invisible to the
    // structured logger the rest of the app is monitored through.
    logger.warn(
      'Cache: Redis get failed, falling back to source fetch',
      { key },
      error instanceof Error ? error : new Error(String(error))
    );
  }

  // Fetch fresh data
  const data = await fetcher();

  // Try to cache the result
  try {
    const client = getRedisClient();
    await client.setex(key, ttl, JSON.stringify(data));
  } catch (error) {
    logger.warn(
      'Cache: Redis set failed (fresh value returned but not cached)',
      { key, ttl },
      error instanceof Error ? error : new Error(String(error))
    );
  }

  return data;
}

/**
 * Set cache value
 */
export async function setCache<T>(
  key: string,
  value: T,
  ttl: number = DEFAULT_TTL
): Promise<void> {
  try {
    const client = getRedisClient();
    await client.setex(key, ttl, JSON.stringify(value));
  } catch (error) {
    logger.warn(
      'Cache: setCache failed',
      { key, ttl },
      error instanceof Error ? error : new Error(String(error))
    );
  }
}

/**
 * Delete cached value
 */
export async function deleteCache(key: string): Promise<void> {
  try {
    const client = getRedisClient();
    await client.del(key);
  } catch (error) {
    logger.warn(
      'Cache: deleteCache failed',
      { key },
      error instanceof Error ? error : new Error(String(error))
    );
  }
}

/**
 * Delete cached values by pattern
 *
 * #460 — uses SCAN instead of KEYS: KEYS blocks the Redis event loop for the
 * full keyspace scan (O(N) stop-the-world), which stalls every other client
 * on a busy instance. SCAN iterates incrementally and deletes per batch.
 */
export async function invalidateCache(pattern: string): Promise<void> {
  try {
    const client = getRedisClient();
    let cursor = '0';
    do {
      const [nextCursor, keys] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 100);
      cursor = nextCursor;
      if (keys.length > 0) {
        await client.del(...keys);
      }
    } while (cursor !== '0');
  } catch (error) {
    logger.warn(
      'Cache: invalidateCache (SCAN) failed',
      { pattern },
      error instanceof Error ? error : new Error(String(error))
    );
  }
}

// Cache key builders
export const CacheKeys = {
  fleetStatus: () => 'skynet:fleet:status',
  nodeDetail: (nodeId: string) => `skynet:node:${nodeId}`,
  nodeMetrics: (nodeId: string) => `skynet:node:${nodeId}:metrics`,
  networkHealth: () => 'skynet:network:health',
  masternodeList: () => 'skynet:masternodes:list',
  blockHeight: () => 'skynet:block:height',
  peerCount: (nodeId: string) => `skynet:node:${nodeId}:peers`,
};

// Cache TTL configuration
export const CacheTTL = {
  fleetStatus: 5,        // 5 seconds
  nodeDetail: 10,        // 10 seconds
  nodeMetrics: 30,       // 30 seconds
  networkHealth: 30,     // 30 seconds
  masternodeList: 60,    // 1 minute
  blockHeight: 2,        // 2 seconds
  peerCount: 10,         // 10 seconds
};

// Aliases used by API routes
export const CACHE_TTLS = {
  health: 5,
  nodes: 10,
  metrics: 30,
  incidents: 15,
  fleet: 5,
};

/**
 * Generate a deterministic cache key from segments + params
 */
export function generateCacheKey(...parts: any[]): string {
  const segments = parts.map(p =>
    typeof p === 'object' ? JSON.stringify(p, Object.keys(p).sort()) : String(p)
  );
  return `skynet:${segments.join(':')}`;
}

/**
 * withCache — wrapper around getCached for route handlers
 */
export async function withCache<T>(
  key: string,
  fetcher: () => Promise<T>,
  ttl: number = DEFAULT_TTL
): Promise<T> {
  return getCached(key, fetcher, ttl);
}

/**
 * Invalidate cache entries by tag/pattern prefix
 */
export async function invalidateByTag(tag: string): Promise<void> {
  return invalidateCache(`skynet:${tag}:*`);
}
