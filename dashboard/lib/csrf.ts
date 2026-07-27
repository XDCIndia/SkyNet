/**
 * CSRF Protection Utility (Issue #610)
 *
 * Checks Origin header on state-changing requests (POST/PUT/DELETE/PATCH)
 * to prevent cross-site request forgery attacks.
 *
 * Fix #283: Strict mode — missing Origin on a browser-UI endpoint is now
 * rejected with 403.  Agent/heartbeat paths use Bearer auth and are exempt.
 */

import { NextRequest, NextResponse } from 'next/server';

// Allowed origins - these should match our app's domains
const ALLOWED_ORIGINS = [
  process.env.NEXTAUTH_URL,
  process.env.NEXT_PUBLIC_APP_URL,
  'https://xdc.openscan.ai',
  'http://localhost:3000',
  'http://localhost:3005',
].filter(Boolean) as string[];

// HTTP methods that modify state and require CSRF protection
const STATE_CHANGING_METHODS = ['POST', 'PUT', 'DELETE', 'PATCH'];

/**
 * Paths exempt from Origin validation.
 * These are server-to-server agent calls that authenticate with Bearer tokens;
 * browser Origin is neither sent nor meaningful for them.
 */
export const CSRF_EXEMPT_PATHS = [
  '/api/v1/nodes/heartbeat',
  '/api/v1/nodes/register',
  // Agent bootstrap/auto-registration. This is the endpoint that MINTS an API
  // key, so by definition the caller has no Bearer token yet and cannot satisfy
  // the token-authenticated bypass below. The Go agent is server-to-server and
  // sends no Origin, so strict mode rejected it with 403 — leaving agents unable
  // to self-register at all, which then surfaced as an endless stream of
  // "Auth fail: Invalid API key" heartbeats from nodes that never got a key.
  //
  // Safe to exempt: CSRF protects against a browser being tricked into making a
  // state-changing request with ambient cookie credentials. This route consumes
  // no cookies and no ambient credentials, so there is nothing for an attacker
  // to ride. It retains its own protections — IP/fingerprint matching before
  // returning an existing key, and hostValidationError() against SSRF.
  '/api/v1/nodes/identify',
] as const;

/**
 * Return true when the pathname matches one of the agent-facing exempt paths.
 */
function isCsrfExemptPath(pathname: string): boolean {
  return CSRF_EXEMPT_PATHS.some((exempt) => pathname === exempt || pathname.startsWith(exempt + '/'));
}

/**
 * Check if a request passes CSRF validation.
 * Returns true if allowed, false if rejected.
 *
 * Strict rules (fix #283):
 *  - Safe methods (GET/HEAD/OPTIONS) → always allowed.
 *  - Paths in CSRF_EXEMPT_PATHS → always allowed (rely on Bearer auth).
 *  - No allowed origins configured → warn + allow (misconfiguration guard).
 *  - Missing Origin on a browser-UI state-changing request → REJECT (403).
 *  - Present Origin must be in ALLOWED_ORIGINS → REJECT if not.
 */
export function validateCSRF(request: NextRequest): boolean {
  // Skip CSRF check for GET/HEAD/OPTIONS (safe methods)
  if (!STATE_CHANGING_METHODS.includes(request.method)) {
    return true;
  }

  // #304 — Token-authenticated server-to-server requests are not browser-initiated
  // and so are not vulnerable to CSRF (no ambient cookie credential to abuse).
  // The route's own authenticateRequest() still validates the Bearer value.
  // This unblocks every agent endpoint without maintaining a drift-prone exempt list.
  const authHeader = request.headers.get('authorization');
  if (authHeader && authHeader.toLowerCase().startsWith('bearer ')) {
    return true;
  }

  // Legacy agent/heartbeat paths kept on exempt list as defense-in-depth for
  // historical clients that may not yet set Authorization.
  if (isCsrfExemptPath(request.nextUrl.pathname)) {
    return true;
  }

  // Skip CSRF check if no allowed origins configured (misconfiguration guard)
  if (ALLOWED_ORIGINS.length === 0) {
    console.warn('CSRF: No allowed origins configured, skipping validation');
    return true;
  }

  const origin = request.headers.get('Origin');

  // Strict mode: missing Origin on a browser-UI endpoint is now rejected
  if (!origin) {
    console.warn(
      `CSRF: Missing Origin header on state-changing request — rejecting. ` +
      `method=${request.method} path=${request.nextUrl.pathname}`
    );
    return false;
  }

  // Check if origin matches allowed origins
  const isAllowed = ALLOWED_ORIGINS.some((allowed) => {
    // Exact match
    if (allowed === origin) return true;
    // Subdomain match for xdc.network — exact apex or a true dotted subdomain,
    // never a substring (which would also match e.g. "evil-xdc.network.attacker").
    if (origin.endsWith('.xdc.network') && (allowed === 'https://xdc.network' || allowed.endsWith('.xdc.network'))) return true;
    return false;
  });

  if (!isAllowed) {
    console.warn(`CSRF: Rejected request from origin: ${origin}`);
  }

  return isAllowed;
}

/**
 * Create a 403 Forbidden response for CSRF failures
 */
export function csrfForbiddenResponse(): NextResponse {
  return NextResponse.json(
    { 
      error: 'Forbidden', 
      code: 'CSRF_INVALID_ORIGIN',
      message: 'Invalid Origin header. Request rejected for security reasons.'
    },
    { status: 403 }
  );
}

/**
 * Middleware-compatible CSRF check
 * Call this in middleware to enforce CSRF protection
 */
export function csrfMiddleware(request: NextRequest): NextResponse | null {
  if (!validateCSRF(request)) {
    return csrfForbiddenResponse();
  }
  return null; // Continue to next handler
}
