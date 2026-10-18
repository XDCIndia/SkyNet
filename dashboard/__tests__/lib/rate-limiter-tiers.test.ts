import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { determineRateLimitTier, getIdentifierForTier, getRateLimitBuckets, checkRateLimit, RATE_LIMIT_TIERS } from '@/lib/rate-limiter';

function reqWith(headers: Record<string, string>): Request {
  return new Request('http://localhost/api/v1/nodes/identify', { headers });
}

const ORIGINAL_TRUST_PROXY_HOPS = process.env.RATE_LIMIT_TRUST_PROXY_HOPS;

describe('getIdentifierForTier — identify keyed by IP, not Bearer (R10)', () => {
  // These tests assert IP-keying behavior; RATE_LIMIT_TRUST_PROXY_HOPS=1
  // simulates the configured-trusted-proxy case (#1046) so X-Real-IP is
  // honored the same way it is in production behind nginx.
  beforeEach(() => {
    process.env.RATE_LIMIT_TRUST_PROXY_HOPS = '1';
  });
  afterEach(() => {
    if (ORIGINAL_TRUST_PROXY_HOPS === undefined) {
      delete process.env.RATE_LIMIT_TRUST_PROXY_HOPS;
    } else {
      process.env.RATE_LIMIT_TRUST_PROXY_HOPS = ORIGINAL_TRUST_PROXY_HOPS;
    }
  });

  const proxyHeaders = { 'x-real-ip': '203.0.113.99' };

  it('ignores the Bearer value for the identify tier', () => {
    const a = getIdentifierForTier(reqWith({ ...proxyHeaders, authorization: 'Bearer aaa' }), 'identify', 'aaa');
    const b = getIdentifierForTier(reqWith({ ...proxyHeaders, authorization: 'Bearer bbb' }), 'identify', 'bbb');
    expect(a).toBe('ip:203.0.113.99');
    expect(a).toBe(b);
  });

  it('rotating Bearer values share one bucket (no virgin-bucket minting)', () => {
    const ids = new Set(
      Array.from({ length: 5 }, (_, i) =>
        getIdentifierForTier(reqWith({ ...proxyHeaders, authorization: `Bearer rot-${i}` }), 'identify', `rot-${i}`)
      )
    );
    expect(ids.size).toBe(1);
  });

  it('still keys authenticated tiers on the API key', () => {
    const id = getIdentifierForTier(reqWith({ ...proxyHeaders, authorization: 'Bearer xdc_abc' }), 'authenticated', 'xdc_abc');
    expect(id.startsWith('key:')).toBe(true);
  });

  it('keys public tier on IP when no key is present', () => {
    expect(getIdentifierForTier(reqWith(proxyHeaders), 'public', null)).toBe('ip:203.0.113.99');
  });
});

describe('getRateLimitBuckets — rotating Bearer cannot bypass the per-IP ceiling (#1091)', () => {
  it('429s at RATE_LIMIT_PUBLIC for 1000 requests with 1000 distinct fake Bearer values', () => {
    process.env.RATE_LIMIT_TRUST_PROXY_HOPS = '1';
    try {
      const ip = '198.51.100.77'; // unique so other tests' buckets don't interfere
      const max = RATE_LIMIT_TIERS.public.maxRequests;
      let allowed = 0;
      for (let i = 0; i < 1000; i++) {
        const key = `fake-${i}`;
        const req = reqWith({ 'x-real-ip': ip, authorization: `Bearer ${key}` });
        const limited = getRateLimitBuckets(req, determineRateLimitTier('GET', '/api/v1/nodes', key), key)
          .some(({ identifier, tier }) => checkRateLimit(identifier, tier).limited);
        if (!limited) allowed++;
      }
      expect(allowed).toBe(max);
    } finally {
      if (ORIGINAL_TRUST_PROXY_HOPS === undefined) delete process.env.RATE_LIMIT_TRUST_PROXY_HOPS;
      else process.env.RATE_LIMIT_TRUST_PROXY_HOPS = ORIGINAL_TRUST_PROXY_HOPS;
    }
  });
});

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
