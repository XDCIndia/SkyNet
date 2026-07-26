/**
 * CORS policy tests (Issue #459).
 *
 * Verifies the middleware-owned CORS behavior in lib/cors.ts:
 *  - default (CORS_ALLOWED_ORIGINS unset) is same-origin only
 *  - no ACAO header when Origin is absent or mismatched (no first-origin fallback)
 *  - preflight (OPTIONS) returns 204 with headers only for allowed origins
 *  - Access-Control-Allow-Credentials is never emitted
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { handleCORS, resolveAllowedOrigin } from '@/lib/cors';

const BASE = 'https://skynet.xdcindia.com/api/v1/nodes';

function makeRequest(
  method: string,
  origin?: string,
  extraHeaders: Record<string, string> = {}
): NextRequest {
  const headers: Record<string, string> = { ...extraHeaders };
  if (origin !== undefined) headers.origin = origin;
  return new NextRequest(new Request(BASE, { method, headers }));
}

describe('CORS default policy (no CORS_ALLOWED_ORIGINS)', () => {
  beforeEach(() => {
    delete process.env.CORS_ALLOWED_ORIGINS;
  });

  it('emits no ACAO when the Origin header is absent', () => {
    const res = handleCORS(makeRequest('GET'), NextResponse.next());
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('echoes the Origin when it matches the request origin (same-origin)', () => {
    const res = handleCORS(
      makeRequest('GET', 'https://skynet.xdcindia.com'),
      NextResponse.next()
    );
    expect(res.headers.get('access-control-allow-origin')).toBe('https://skynet.xdcindia.com');
    expect(res.headers.get('vary')).toContain('Origin');
  });

  it('emits no ACAO for a mismatched cross-origin request (no fallback)', () => {
    const res = handleCORS(
      makeRequest('GET', 'https://evil.example.com'),
      NextResponse.next()
    );
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    expect(res.headers.get('access-control-allow-methods')).toBeNull();
  });

  it('never emits Access-Control-Allow-Credentials', () => {
    const res = handleCORS(
      makeRequest('GET', 'https://skynet.xdcindia.com'),
      NextResponse.next()
    );
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
  });

  describe('preflight (OPTIONS)', () => {
    it('returns 204 with full CORS headers for an allowed origin', () => {
      const res = handleCORS(
        makeRequest('OPTIONS', 'https://skynet.xdcindia.com'),
        NextResponse.next()
      );
      expect(res.status).toBe(204);
      expect(res.headers.get('access-control-allow-origin')).toBe('https://skynet.xdcindia.com');
      expect(res.headers.get('access-control-allow-methods')).toContain('GET');
      expect(res.headers.get('access-control-allow-headers')).toContain('Authorization');
      expect(res.headers.get('access-control-max-age')).toBe('86400');
      expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    });

    it('returns 204 without ACAO for a disallowed origin (browser will block)', () => {
      const res = handleCORS(
        makeRequest('OPTIONS', 'https://evil.example.com'),
        NextResponse.next()
      );
      expect(res.status).toBe(204);
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
    });
  });
});

describe('CORS with CORS_ALLOWED_ORIGINS configured', () => {
  afterEach(() => {
    delete process.env.CORS_ALLOWED_ORIGINS;
  });

  it('allows exact-match origins from the allowlist', () => {
    process.env.CORS_ALLOWED_ORIGINS = 'https://a.example.com, https://b.example.com';
    expect(
      resolveAllowedOrigin(makeRequest('GET', 'https://b.example.com'))
    ).toBe('https://b.example.com');
  });

  it('rejects origins not in the allowlist — never falls back to allowedOrigins[0]', () => {
    process.env.CORS_ALLOWED_ORIGINS = 'https://a.example.com,https://b.example.com';
    expect(
      resolveAllowedOrigin(makeRequest('GET', 'https://evil.example.com'))
    ).toBeNull();
  });

  it('emits no ACAO when Origin is absent even with an allowlist configured', () => {
    process.env.CORS_ALLOWED_ORIGINS = 'https://a.example.com';
    expect(resolveAllowedOrigin(makeRequest('GET'))).toBeNull();
  });

  it('honors an explicit operator-configured wildcard', () => {
    process.env.CORS_ALLOWED_ORIGINS = '*';
    const res = handleCORS(
      makeRequest('GET', 'https://anything.example.com'),
      NextResponse.next()
    );
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });
});
