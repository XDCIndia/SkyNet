import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET } from '@/app/api/v1/internal/metrics/route';
import {
  _resetObservationsForTesting,
  checkRateLimit,
} from '@/lib/rate-limiter';

function req(headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(new URL('http://localhost/api/internal/metrics'), {
    method: 'GET',
    headers: new Headers(headers),
  });
}

describe('GET /api/internal/metrics (#168)', () => {
  beforeEach(() => {
    _resetObservationsForTesting();
    process.env.API_KEYS = 'test_master_key_12345';
  });

  afterEach(() => {
    _resetObservationsForTesting();
  });

  it('returns 401 without a bearer token', async () => {
    const res = await GET(req());
    expect(res.status).toBe(401);
  });

  it('returns 401 with an invalid bearer token', async () => {
    const res = await GET(req({ authorization: 'Bearer bogus' }));
    expect(res.status).toBe(401);
  });

  it('returns Prometheus text format with the expected metric names', async () => {
    // Record some traffic first
    checkRateLimit('ip:10.0.0.1', 'public');
    checkRateLimit('key:abcdef', 'authenticated');

    const res = await GET(
      req({ authorization: 'Bearer test_master_key_12345' })
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/text\/plain/);

    const body = await res.text();
    expect(body).toContain('skynet_rate_limit_observed_requests_per_min');
    expect(body).toContain('skynet_rate_limit_decisions_total');
    expect(body).toContain('skynet_rate_limit_ceiling');
    expect(body).toContain('skynet_rate_limit_store_keys');
    // Confirm tier+label permutations show up
    expect(body).toMatch(/tier="public"/);
    expect(body).toMatch(/tier="authenticated"/);
    expect(body).toMatch(/identifier_type="ip"/);
    expect(body).toMatch(/identifier_type="key"/);
  });

  it('exposes the configured rate-limit ceiling per tier', async () => {
    const res = await GET(
      req({ authorization: 'Bearer test_master_key_12345' })
    );
    const body = await res.text();
    // Default ceilings from RATE_LIMIT_TIERS: public=600, authenticated=1200, heartbeat=600
    expect(body).toMatch(/skynet_rate_limit_ceiling\{tier="public"\}\s+\d+/);
    expect(body).toMatch(/skynet_rate_limit_ceiling\{tier="authenticated"\}\s+\d+/);
    expect(body).toMatch(/skynet_rate_limit_ceiling\{tier="heartbeat"\}\s+\d+/);
  });
});
