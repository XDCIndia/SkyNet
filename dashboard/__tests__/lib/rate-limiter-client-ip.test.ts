import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { getClientIP } from '@/lib/rate-limiter';

function req(headers: Record<string, string>): Request {
  return new Request('http://localhost/api/test', { headers });
}

const ORIGINAL_TRUST_PROXY_HOPS = process.env.RATE_LIMIT_TRUST_PROXY_HOPS;

afterEach(() => {
  if (ORIGINAL_TRUST_PROXY_HOPS === undefined) {
    delete process.env.RATE_LIMIT_TRUST_PROXY_HOPS;
  } else {
    process.env.RATE_LIMIT_TRUST_PROXY_HOPS = ORIGINAL_TRUST_PROXY_HOPS;
  }
});

describe('getClientIP — untrusted by default (#1046)', () => {
  beforeEach(() => {
    delete process.env.RATE_LIMIT_TRUST_PROXY_HOPS;
  });

  it("returns 'unknown' for a spoofed X-Real-IP when no proxy is configured", () => {
    expect(getClientIP(req({ 'x-real-ip': '203.0.113.10' }))).toBe('unknown');
  });

  it("ignores X-Forwarded-For entirely when no proxy is configured", () => {
    expect(getClientIP(req({ 'x-forwarded-for': '203.0.113.10' }))).toBe('unknown');
  });

  it('collapses a rotating X-Real-IP into one shared bucket — no fresh bucket per request', () => {
    const ids = new Set(
      Array.from({ length: 10 }, (_, i) => getClientIP(req({ 'x-real-ip': `10.0.0.${i}` })))
    );
    expect(ids.size).toBe(1);
    expect(ids.has('unknown')).toBe(true);
  });

  it("returns 'unknown' with no headers at all (no socket available on a Fetch Request)", () => {
    expect(getClientIP(req({}))).toBe('unknown');
  });

  it('explicit RATE_LIMIT_TRUST_PROXY_HOPS=0 behaves identically to unset', () => {
    process.env.RATE_LIMIT_TRUST_PROXY_HOPS = '0';
    expect(getClientIP(req({ 'x-real-ip': '203.0.113.10' }))).toBe('unknown');
  });

  it('a non-numeric hop count is treated as untrusted (fail safe, not fail open)', () => {
    process.env.RATE_LIMIT_TRUST_PROXY_HOPS = 'not-a-number';
    expect(getClientIP(req({ 'x-real-ip': '203.0.113.10' }))).toBe('unknown');
  });

  it('a negative hop count is treated as untrusted', () => {
    process.env.RATE_LIMIT_TRUST_PROXY_HOPS = '-1';
    expect(getClientIP(req({ 'x-real-ip': '203.0.113.10' }))).toBe('unknown');
  });
});

describe('getClientIP — trusted proxy configured (RATE_LIMIT_TRUST_PROXY_HOPS=1, matches production nginx)', () => {
  beforeEach(() => {
    process.env.RATE_LIMIT_TRUST_PROXY_HOPS = '1';
  });

  it('prefers X-Real-IP (set by our nginx from $remote_addr)', () => {
    expect(
      getClientIP(req({ 'x-real-ip': '203.0.113.10', 'x-forwarded-for': '1.2.3.4, 203.0.113.10' }))
    ).toBe('203.0.113.10');
  });

  it('ignores a client-supplied first XFF entry when X-Real-IP is present', () => {
    expect(
      getClientIP(req({ 'x-real-ip': '198.51.100.7', 'x-forwarded-for': '6.6.6.6' }))
    ).toBe('198.51.100.7');
  });

  it('falls back to the LAST XFF entry (the one our proxy appended) when X-Real-IP is absent', () => {
    expect(getClientIP(req({ 'x-forwarded-for': '6.6.6.6, 7.7.7.7, 203.0.113.10' }))).toBe(
      '203.0.113.10'
    );
  });

  it('handles a single XFF entry', () => {
    expect(getClientIP(req({ 'x-forwarded-for': '203.0.113.10' }))).toBe('203.0.113.10');
  });

  it("returns 'unknown' with no proxy headers present at all", () => {
    expect(getClientIP(req({}))).toBe('unknown');
  });

  it('trims whitespace', () => {
    expect(getClientIP(req({ 'x-real-ip': '  203.0.113.10 ' }))).toBe('203.0.113.10');
  });

  it('a legitimate client behind the configured trusted proxy keeps a stable, real identity', () => {
    // Simulates nginx overwriting X-Real-IP with $remote_addr on every hop —
    // the client's real IP is stable regardless of what it sends itself.
    const a = getClientIP(req({ 'x-real-ip': '203.0.113.55', 'x-forwarded-for': 'whatever-client-sent, 203.0.113.55' }));
    const b = getClientIP(req({ 'x-real-ip': '203.0.113.55', 'x-forwarded-for': 'something-else, 203.0.113.55' }));
    expect(a).toBe('203.0.113.55');
    expect(a).toBe(b);
  });
});

describe('getClientIP — chained trusted proxies (RATE_LIMIT_TRUST_PROXY_HOPS=2)', () => {
  beforeEach(() => {
    process.env.RATE_LIMIT_TRUST_PROXY_HOPS = '2';
  });

  it('reads the entry two positions from the right when X-Real-IP is absent', () => {
    // attacker-supplied leftmost entry, then two trusted-appended entries.
    expect(
      getClientIP(req({ 'x-forwarded-for': 'evil, 203.0.113.10, 10.0.0.1' }))
    ).toBe('203.0.113.10');
  });

  it("falls back to 'unknown' when there are fewer entries than configured hops", () => {
    expect(getClientIP(req({ 'x-forwarded-for': '203.0.113.10' }))).toBe('unknown');
  });
});
