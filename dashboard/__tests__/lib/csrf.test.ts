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

/**
 * Design-decision pin for audit finding #1049 ("blanket CSRF bypass on any
 * Bearer request").
 *
 * CSRF exists to stop a browser from being tricked into making a
 * state-changing request that rides on AMBIENT credentials the browser
 * attaches automatically — cookies. A request carrying an explicit
 * `Authorization: Bearer` header is not ambient: no browser attaches that
 * header on its own, so skipping Origin validation for it is the standard,
 * correct behavior for a pure token API (see the `#304` bypass tested
 * above) — PROVIDED the app never also authenticates state-changing
 * requests via a cookie/session that a browser WOULD attach automatically.
 *
 * As of this fix, it does not: there is no cookie-based auth path anywhere
 * in app/ or lib/ (grepped for `.cookies.get(`, `next/headers` cookies(),
 * `document.cookie`, and reading the `Cookie` header — zero hits), and the
 * one "session" concept in the codebase (lib/rbac.ts issueSessionToken /
 * verifySessionToken) is carried via the Authorization header, not a
 * cookie.
 *
 * This guard fails loudly the day someone adds a cookie/session-cookie auth
 * path, because that is exactly the change that would turn the Bearer
 * exemption in lib/csrf.ts into a real CSRF hole — at which point the
 * exemption must be narrowed (e.g. back to the documented
 * CSRF_EXEMPT_PATHS list) rather than left blanket.
 */
describe('validateCSRF — Bearer bypass is safe only because no cookie auth path exists (#1049)', () => {
  it('has zero cookie-based auth surface in app/ or lib/', () => {
    const fs = require('node:fs') as typeof import('node:fs');
    const path = require('node:path') as typeof import('node:path');

    const ROOTS = ['app', 'lib'].map((d) => path.resolve(__dirname, '../../', d));
    const COOKIE_AUTH_PATTERNS = [
      /\.cookies\.get\(/,
      /\bcookies\(\)\.get\(/, // next/headers cookies()
      /document\.cookie/,
      /headers\.get\(\s*['"]cookie['"]\s*\)/i,
    ];

    const offenders: string[] = [];

    function walk(dir: string) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name)) {
          const content = fs.readFileSync(full, 'utf8');
          if (COOKIE_AUTH_PATTERNS.some((re) => re.test(content))) {
            offenders.push(path.relative(path.resolve(__dirname, '../../'), full));
          }
        }
      }
    }

    for (const root of ROOTS) walk(root);

    expect(
      offenders,
      'A cookie-based auth path was found. lib/csrf.ts skips Origin validation ' +
        'for ANY Authorization: Bearer request on the assumption that nothing in ' +
        'this app authenticates state-changing requests via a browser-attached ' +
        'cookie. That assumption just broke — re-scope the CSRF exemption ' +
        '(e.g. back to CSRF_EXEMPT_PATHS) before merging.'
    ).toEqual([]);
  });
});
