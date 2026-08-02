/**
 * Unit tests for lib/cache.ts (Issue #984)
 *
 * lib/cache.ts's in-memory Map (`memStore`, backing memGet/memSet/withCacheMem)
 * had no size cap — only a 60s TTL-based prune. Several callers key it with
 * caller/attacker-influenced values with effectively unbounded cardinality
 * (e.g. app/api/v1/stats/xdpos-panel's `chainId` query param, and
 * lib/sealing-accountability's per-epoch key), so a burst of distinct keys
 * within a single TTL window grows the map without bound before any of them
 * individually expire.
 *
 * This suite proves:
 *  1. the map now stops growing once it is far past its cap (bug reproduces
 *     as a hard failure without the fix — see PR description for the
 *     failing-before/passing-after run),
 *  2. lookups for evicted/never-existing keys still behave like a clean
 *     cache miss (undefined) rather than an error,
 *  3. withCacheMem still falls through to the real fetcher after an
 *     eviction — an eviction must never surface as an error, and must never
 *     be mistaken for a legitimate cached value.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  memGet,
  memSet,
  withCacheMem,
  MAX_MEM_ENTRIES,
  _memStoreSizeForTesting,
  _resetMemStoreForTesting,
} from '@/lib/cache';

describe('lib/cache.ts — bounded in-memory cache (#984)', () => {
  beforeEach(() => {
    _resetMemStoreForTesting();
  });

  it('stops growing once insertions run well past the cap', () => {
    const INSERTS = MAX_MEM_ENTRIES * 5;
    for (let i = 0; i < INSERTS; i++) {
      memSet(`repro:${i}`, i, 300);
    }

    const size = _memStoreSizeForTesting();
    expect(size).toBeLessThanOrEqual(MAX_MEM_ENTRIES);
    expect(size).toBeGreaterThan(0);
  });

  it('keeps recently-set keys retrievable after the cap is exceeded (LRU, not random drop)', () => {
    const INSERTS = MAX_MEM_ENTRIES * 3;
    for (let i = 0; i < INSERTS; i++) {
      memSet(`recency:${i}`, i, 300);
    }

    // The most-recently-set keys must have survived eviction.
    const lastKey = `recency:${INSERTS - 1}`;
    expect(memGet<number>(lastKey)).toBe(INSERTS - 1);

    // The earliest keys must have been evicted (proves the cap actually
    // bounds memory rather than merely being decorative).
    expect(memGet<number>('recency:0')).toBeUndefined();
  });

  it('a key that reads as evicted behaves exactly like a clean cache miss', () => {
    for (let i = 0; i < MAX_MEM_ENTRIES * 3; i++) {
      memSet(`flood:${i}`, i, 300);
    }
    // Must be `undefined`, not throw, not return a stale/garbage value.
    expect(memGet('flood:0')).toBeUndefined();
  });

  it('withCacheMem falls through to the fetcher after eviction instead of erroring or hanging', async () => {
    for (let i = 0; i < MAX_MEM_ENTRIES * 3; i++) {
      memSet(`flood2:${i}`, i, 300);
    }

    let calls = 0;
    const result = await withCacheMem('flood2:0', 60_000, async () => {
      calls += 1;
      return 'fresh-value';
    });

    expect(result).toBe('fresh-value');
    expect(calls).toBe(1);

    // A second call within TTL must hit the now-repopulated cache, not
    // refetch — eviction must not have wedged the entry into a permanent
    // miss.
    const second = await withCacheMem('flood2:0', 60_000, async () => {
      calls += 1;
      return 'should-not-be-called';
    });
    expect(second).toBe('fresh-value');
    expect(calls).toBe(1);
  });

  it('reading a genuinely absent key still returns undefined (unchanged miss semantics)', () => {
    expect(memGet('this-key-was-never-set')).toBeUndefined();
  });
});
