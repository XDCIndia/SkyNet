/**
 * CSRF validation tests — there was no coverage for lib/csrf at all, which is
 * how the agent-bootstrap regression below reached production unnoticed.
 *
 * The regression: strict mode (#283) rejects state-changing requests with no
 * Origin header. /api/v1/nodes/identify is the endpoint that MINTS an agent's
 * API key, so its caller has no Bearer token yet and cannot use the
 * token-authenticated bypass. The Go agent sends no Origin either, so every
 * self-registration attempt got a 403 — which then showed up in production as a
 * continuous stream of "Auth fail: Invalid API key" heartbeats from node UUIDs
 * that had no row in skynet.nodes.
 */

import { describe, it, expect } from 'vitest';
import { NextRequest } from 'next/server';
import { validateCSRF, CSRF_EXEMPT_PATHS } from '@/lib/csrf';

function req(
  method: string,
  path: string,
  headers: Record<string, string> = {}
): NextRequest {
  return new NextRequest(`https://skynet.xdcindia.com${path}`, {
    method,
    headers,
  });
}

describe('validateCSRF — agent bootstrap paths', () => {
  it('allows /api/v1/nodes/identify with no Origin and no Bearer token', () => {
    // This is exactly the Go agent's self-registration request.
    expect(validateCSRF(req('POST', '/api/v1/nodes/identify'))).toBe(true);
  });

  it('lists identify as exempt', () => {
    expect(CSRF_EXEMPT_PATHS).toContain('/api/v1/nodes/identify');
  });

  it('keeps the pre-existing agent paths exempt', () => {
    expect(validateCSRF(req('POST', '/api/v1/nodes/heartbeat'))).toBe(true);
    expect(validateCSRF(req('POST', '/api/v1/nodes/register'))).toBe(true);
  });

  it('exempts sub-paths of an exempt prefix', () => {
    // e.g. /api/v1/nodes/heartbeat/<id>
    expect(validateCSRF(req('POST', '/api/v1/nodes/heartbeat/abc'))).toBe(true);
  });

  it('does not exempt a path that merely starts with the same string', () => {
    // '/api/v1/nodes/identifyX' must NOT match '/api/v1/nodes/identify'.
    const result = validateCSRF(req('POST', '/api/v1/nodes/identifyX'));
    expect(result).toBe(false);
  });
});

describe('validateCSRF — protection still applies elsewhere', () => {
  it('rejects a state-changing request to a browser endpoint with no Origin', () => {
    expect(validateCSRF(req('POST', '/api/v1/alerts/rules'))).toBe(false);
  });

  it('rejects a state-changing request from a foreign Origin', () => {
    expect(
      validateCSRF(
        req('POST', '/api/v1/alerts/rules', { Origin: 'https://evil.example.com' })
      )
    ).toBe(false);
  });

  it('does not let a lookalike domain pass the xdc.network subdomain check', () => {
    expect(
      validateCSRF(
        req('POST', '/api/v1/alerts/rules', {
          Origin: 'https://evil-xdc.network.attacker.com',
        })
      )
    ).toBe(false);
  });

  it('allows safe methods regardless of Origin', () => {
    for (const m of ['GET', 'HEAD', 'OPTIONS']) {
      expect(validateCSRF(req(m, '/api/v1/alerts/rules'))).toBe(true);
    }
  });

  it('allows any path when the caller presents a Bearer token (#304)', () => {
    expect(
      validateCSRF(
        req('POST', '/api/v1/alerts/rules', { Authorization: 'Bearer abc123' })
      )
    ).toBe(true);
  });

  it('treats the Bearer scheme case-insensitively', () => {
    expect(
      validateCSRF(
        req('POST', '/api/v1/alerts/rules', { Authorization: 'bearer abc123' })
      )
    ).toBe(true);
  });

  it('does not accept a non-Bearer Authorization scheme as a bypass', () => {
    expect(
      validateCSRF(
        req('POST', '/api/v1/alerts/rules', { Authorization: 'Basic dXNlcjpwdw==' })
      )
    ).toBe(false);
  });
});
