/**
 * CORS handling for API routes (Issue #459).
 *
 * Single owner of CORS response headers — middleware imports from here and
 * next.config.mjs no longer emits any Access-Control-* headers.
 *
 * Policy:
 *  - Default (CORS_ALLOWED_ORIGINS unset): same-origin only. A cross-origin
 *    browser request gets NO Access-Control-Allow-Origin header, so the
 *    browser blocks it. Non-browser clients (curl, agents) send no Origin
 *    and are unaffected — CORS is a browser-enforced contract.
 *  - CORS_ALLOWED_ORIGINS set: comma-separated allowlist, exact match.
 *  - No Origin header or a mismatched Origin → no ACAO header (never a
 *    fallback to a "first allowed origin", which would lie to the browser
 *    about what is permitted).
 *  - Access-Control-Allow-Credentials is never emitted: auth is via
 *    Authorization header, not cookies.
 */

import { NextRequest, NextResponse } from 'next/server';

const CORS_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'];
const CORS_HEADERS = [
  'Content-Type',
  'Authorization',
  'X-API-Version',
  'X-Request-ID',
  'X-Node-ID',
];
const CORS_MAX_AGE = 86400;

/**
 * Configured allowlist from the environment. Returns null when unset
 * (meaning: same-origin only).
 */
function configuredOrigins(): string[] | null {
  const raw = process.env.CORS_ALLOWED_ORIGINS;
  if (!raw) return null;
  const origins = raw.split(',').map((o) => o.trim()).filter(Boolean);
  return origins.length > 0 ? origins : null;
}

/**
 * The origin a same-origin request would carry for this request URL.
 */
function requestOrigin(req: NextRequest): string {
  const url = req.nextUrl;
  return `${url.protocol}//${url.host}`;
}

/**
 * Resolve which ACAO value (if any) this request is entitled to.
 * Returns null when no ACAO header should be emitted.
 */
export function resolveAllowedOrigin(req: NextRequest): string | null {
  const origin = req.headers.get('origin');
  if (!origin) return null;

  const allowed = configuredOrigins();
  if (allowed) {
    if (allowed.includes('*')) return '*';
    return allowed.includes(origin) ? origin : null;
  }

  // Default: same-origin only — echo the Origin only when it matches the
  // request's own origin.
  return origin === requestOrigin(req) ? origin : null;
}

/**
 * Apply CORS headers to a response and short-circuit preflight (OPTIONS)
 * requests with a 204. Preflight responses include CORS headers only when
 * the Origin is allowed; a disallowed preflight still returns 204 but
 * without ACAO, so the browser refuses the follow-up request.
 */
export function handleCORS(req: NextRequest, response: NextResponse): NextResponse {
  const allowedOrigin = resolveAllowedOrigin(req);

  if (allowedOrigin) {
    response.headers.set('Access-Control-Allow-Origin', allowedOrigin);
    if (allowedOrigin !== '*') {
      response.headers.append('Vary', 'Origin');
    }
    response.headers.set('Access-Control-Allow-Methods', CORS_METHODS.join(', '));
    response.headers.set('Access-Control-Allow-Headers', CORS_HEADERS.join(', '));
    response.headers.set('Access-Control-Max-Age', String(CORS_MAX_AGE));
  }

  if (req.method === 'OPTIONS') {
    return new NextResponse(null, {
      status: 204,
      headers: response.headers,
    });
  }

  return response;
}
