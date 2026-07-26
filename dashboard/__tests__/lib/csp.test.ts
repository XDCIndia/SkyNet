/**
 * CSP tests (Issue #459).
 *
 * Verifies lib/csp.ts:
 *  - production script-src is nonce-based with 'strict-dynamic' and contains
 *    neither 'unsafe-inline' nor 'unsafe-eval'
 *  - dev script-src keeps 'unsafe-inline'/'unsafe-eval' for Fast Refresh
 *  - nonces are unique per call and base64-encoded
 *  - the rest of the policy is intact in both modes
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { buildCspHeader, generateNonce } from '@/lib/csp';

function scriptSrcOf(csp: string): string {
  const directive = csp.split('; ').find((d) => d.startsWith('script-src'));
  expect(directive).toBeDefined();
  return directive!;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('buildCspHeader in production', () => {
  it('uses the per-request nonce with strict-dynamic and no unsafe-inline/unsafe-eval', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const csp = buildCspHeader('dGVzdC1ub25jZQ==');
    const scriptSrc = scriptSrcOf(csp);
    expect(scriptSrc).toContain("'nonce-dGVzdC1ub25jZQ=='");
    expect(scriptSrc).toContain("'strict-dynamic'");
    expect(scriptSrc).toContain("'self'");
    expect(scriptSrc).not.toContain('unsafe-inline');
    expect(scriptSrc).not.toContain('unsafe-eval');
  });

  it('emits a distinct nonce per request', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const a = generateNonce();
    const b = generateNonce();
    expect(a).not.toBe(b);
    expect(scriptSrcOf(buildCspHeader(a))).toContain(`'nonce-${a}'`);
    expect(scriptSrcOf(buildCspHeader(b))).toContain(`'nonce-${b}'`);
  });

  it('keeps the remaining directives intact', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const csp = buildCspHeader(generateNonce());
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain('upgrade-insecure-requests');
  });
});

describe('buildCspHeader outside production (dev/test)', () => {
  it('keeps unsafe-inline and unsafe-eval for Fast Refresh', () => {
    vi.stubEnv('NODE_ENV', 'development');
    const scriptSrc = scriptSrcOf(buildCspHeader(generateNonce()));
    expect(scriptSrc).toContain("'unsafe-inline'");
    expect(scriptSrc).toContain("'unsafe-eval'");
  });
});

describe('generateNonce', () => {
  it('returns base64 of 16 random bytes (24 chars with padding)', () => {
    const nonce = generateNonce();
    expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
  });
});
