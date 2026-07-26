import { describe, it, expect } from 'vitest';
import { determineRateLimitTier, RATE_LIMIT_TIERS } from '@/lib/rate-limiter';

describe('determineRateLimitTier — identify tier (R9)', () => {
  it('routes /nodes/identify to the identify tier without a key', () => {
    expect(determineRateLimitTier('POST', '/api/v1/nodes/identify', null)).toBe('identify');
  });

  it('routes /nodes/identify to the identify tier even with a key', () => {
    // Identify callers are keyless by design; a leaked key must not widen it.
    expect(determineRateLimitTier('POST', '/api/v1/nodes/identify', 'xdc_abc')).toBe('identify');
  });

  it('keeps the heartbeat mapping intact', () => {
    expect(determineRateLimitTier('POST', '/api/v1/nodes/heartbeat', null)).toBe('heartbeat');
  });

  it('leaves other public paths on the public tier', () => {
    expect(determineRateLimitTier('GET', '/api/v1/nodes', null)).toBe('public');
  });

  it('identify tier is far tighter than public', () => {
    expect(RATE_LIMIT_TIERS.identify.maxRequests).toBeLessThanOrEqual(10);
    expect(RATE_LIMIT_TIERS.identify.maxRequests).toBeLessThan(
      RATE_LIMIT_TIERS.public.maxRequests
    );
  });
});
