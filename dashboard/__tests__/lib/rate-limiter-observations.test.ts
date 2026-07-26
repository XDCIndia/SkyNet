import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import {
  checkRateLimit,
  getRateLimitObservations,
  _resetObservationsForTesting,
  RATE_LIMIT_TIERS,
} from '@/lib/rate-limiter';

describe('rate-limiter observation buffer (#168)', () => {
  beforeEach(() => {
    _resetObservationsForTesting();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-29T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    _resetObservationsForTesting();
  });

  it('records one allowed observation per checkRateLimit call', () => {
    checkRateLimit('ip:1.2.3.4', 'public');
    checkRateLimit('ip:1.2.3.4', 'public');
    checkRateLimit('ip:1.2.3.4', 'public');

    const obs = getRateLimitObservations();
    expect(obs).toHaveLength(1);
    expect(obs[0]).toMatchObject({
      tier: 'public',
      identifierType: 'ip',
      count: 3,
      limited: 0,
    });
  });

  it('classifies identifier types from the prefix', () => {
    checkRateLimit('ip:1.2.3.4', 'public');
    checkRateLimit('key:abc123', 'authenticated');
    checkRateLimit('node-42', 'heartbeat');

    const types = new Set(getRateLimitObservations().map(o => o.identifierType));
    expect(types).toEqual(new Set(['ip', 'key', 'node']));
  });

  it('separates buckets by tier', () => {
    checkRateLimit('ip:1.2.3.4', 'public');
    checkRateLimit('key:abc', 'authenticated');

    const obs = getRateLimitObservations();
    const tiers = obs.map(o => o.tier).sort();
    expect(tiers).toEqual(['authenticated', 'public']);
  });

  it('separates buckets by minute', () => {
    checkRateLimit('ip:1.2.3.4', 'public');
    vi.advanceTimersByTime(60_001); // cross minute boundary
    checkRateLimit('ip:1.2.3.4', 'public');

    const obs = getRateLimitObservations();
    expect(obs).toHaveLength(2);
    expect(obs[0]!.minute).not.toBe(obs[1]!.minute);
  });

  it('counts limited decisions separately when ceiling is exceeded', () => {
    // Force a tiny ceiling for deterministic test
    const original = RATE_LIMIT_TIERS.public.maxRequests;
    (RATE_LIMIT_TIERS.public as { maxRequests: number }).maxRequests = 2;
    try {
      checkRateLimit('ip:9.9.9.9', 'public'); // allowed
      checkRateLimit('ip:9.9.9.9', 'public'); // allowed
      checkRateLimit('ip:9.9.9.9', 'public'); // limited
      checkRateLimit('ip:9.9.9.9', 'public'); // limited

      const bucket = getRateLimitObservations().find(o => o.tier === 'public');
      expect(bucket).toBeDefined();
      expect(bucket!.count).toBe(4);
      expect(bucket!.limited).toBe(2);
    } finally {
      (RATE_LIMIT_TIERS.public as { maxRequests: number }).maxRequests = original;
    }
  });

  it('prunes buckets older than the 10-minute retention window', () => {
    checkRateLimit('ip:1.2.3.4', 'public');
    expect(getRateLimitObservations()).toHaveLength(1);

    // Jump 11 minutes forward and record one more — the old bucket should be pruned
    vi.advanceTimersByTime(11 * 60_000);
    checkRateLimit('ip:1.2.3.4', 'public');

    const obs = getRateLimitObservations();
    expect(obs).toHaveLength(1);
    expect(obs[0]!.count).toBe(1);
  });
});
