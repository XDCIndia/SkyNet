/**
 * XDC SkyNet - Enhanced Middleware
 * Provides request ID tracing, rate limiting, security headers, and API versioning
 */

import { NextRequest, NextResponse } from 'next/server';
import { generateRequestId, getRequestIdFromHeader, runWithContext } from './lib/request-context';
import { logger } from './lib/logger';
import {
  checkRateLimit,
  checkRateLimitRedis,
  createRateLimitHeaders,
  getIdentifierForTier,
  determineRateLimitTier,
  getClientIP,
  isRateLimitingEnabled,
  maybeWarnNoRedis,
} from './lib/rate-limiter';
import { csrfMiddleware } from './lib/csrf';
import { handleCORS } from './lib/cors';
import { logApiRequest } from './lib/request-logger';
import { generateNonce, buildCspHeader } from './lib/csp';

// =============================================================================
// Configuration
// =============================================================================

const API_VERSIONS = ['v1', 'v2'];
const DEPRECATED_VERSIONS: string[] = [];
const SUNSET_DATES: Record<string, string> = {};

// =============================================================================
// Security Headers
// =============================================================================

const SECURITY_HEADERS: Record<string, string> = {
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
  'X-DNS-Prefetch-Control': 'on',
  'X-Download-Options': 'noopen',
  'X-XSS-Protection': '1; mode=block',
};

// =============================================================================
// API Version Handling
// =============================================================================

function getApiVersion(req: NextRequest): string {
  const version = req.headers.get('x-api-version');
  if (version && API_VERSIONS.includes(version)) {
    return version;
  }
  // Default to v1
  return 'v1';
}

function addVersionHeaders(response: NextResponse, version: string): void {
  response.headers.set('X-API-Version', version);

  if (DEPRECATED_VERSIONS.includes(version)) {
    response.headers.set('Deprecation', 'true');
    if (SUNSET_DATES[version]) {
      response.headers.set('Sunset', SUNSET_DATES[version]);
    }
  }
}

// =============================================================================
// CORS Handling — owned by lib/cors.ts (Issue #459: same-origin default,
// no ACAO on absent/mismatched Origin, no first-origin fallback).
// =============================================================================

// =============================================================================
// Rate Limiting
// =============================================================================

/**
 * Apply rate limiting to API requests.
 *
 * Fix #287: tries Redis first (cross-instance, restart-safe); falls back to
 * the in-memory sliding-window when Redis is not configured or unavailable.
 * Adds X-RateLimit-Source header so ops can detect which backend was used.
 */
async function applyRateLimit(
  req: NextRequest,
  path: string
): Promise<{ limited: boolean; result?: ReturnType<typeof checkRateLimit>; source?: string }> {
  // Apply to /api/v1/* and /api/v2/* routes
  if (!path.startsWith('/api/v1/') && !path.startsWith('/api/v2/')) {
    return { limited: false };
  }

  // Extract API key from Authorization header
  const authHeader = req.headers.get('authorization');
  const apiKey = authHeader?.replace('Bearer ', '') || null;

  // Determine rate limit tier
  const tier = determineRateLimitTier(req.method, path, apiKey);

  // Get appropriate identifier
  const identifier = getIdentifierForTier(req, tier, apiKey);

  // Try Redis-backed check first (#287)
  const redisResult = await checkRateLimitRedis(identifier, tier);
  if (redisResult !== null) {
    return { limited: redisResult.limited, result: redisResult, source: 'redis' };
  }

  // Fall back to in-memory sliding window
  const result = checkRateLimit(identifier, tier);
  return { limited: result.limited, result, source: 'local' };
}

// =============================================================================
// API Authentication (Issue #519)
// =============================================================================

const ADMIN_SECRET = process.env.ADMIN_SECRET;

/**
 * Check if request is authenticated for admin endpoints
 */
function checkAdminAuth(req: NextRequest): boolean {
  const adminSecret = req.headers.get('X-Admin-Secret');
  if (!ADMIN_SECRET || !adminSecret) return false;
  return adminSecret === ADMIN_SECRET;
}

// #1048: there used to be a `checkApiKey(req)` gate here that always
// returned `true` (including for every write method), which is worse than
// having no gate at all — it read as a working middleware-level auth check
// when it never rejected a single request. Removed rather than "fixed"
// because per-route auth is the actual design here, not a middleware gate:
// every write route (POST/PUT/PATCH/DELETE) in app/api/v1 either calls
// authenticateRequest (lib/auth.ts) itself, or has its own explicit
// credential check appropriate to its threat model (checkAdminAuth above
// for /api/v1/admin/*, a timing-safe secret header for
// /api/v1/maintenance/cleanup, a path/body capability token for
// /api/v1/heartbeat/[token] and /api/v1/status/{subscribe,verify,unsubscribe},
// or documented-open registration for /api/v1/nodes/{register,identify} —
// see #1050 for the auto-registration hardening on the latter). Middleware
// cannot express per-route authorization (which permission a given node key
// needs, or "does this key own this node"), so gating here would either
// duplicate the route's own check or be wrong. If a future write route ships
// without its own auth, that is a bug in that route, not something a
// blanket middleware boolean can catch.

// =============================================================================
// Main Middleware
// =============================================================================

export async function middleware(req: NextRequest) {
  // Emit one-time startup warning if production + no Redis (#287)
  maybeWarnNoRedis();

  const startTime = Date.now();
  const requestId = getRequestIdFromHeader(req) || generateRequestId();
  const apiVersion = getApiVersion(req);
  const path = req.nextUrl.pathname;

  // Run request handling in context
  return runWithContext(
    {
      requestId,
      startTime,
      path,
      method: req.method,
      userAgent: req.headers.get('user-agent') || undefined,
      ip: getClientIP(req),
    },
    async () => {
      try {
        // Log request start
        logger.debug('Request started', {
          method: req.method,
          path,
          query: req.nextUrl.search,
          apiVersion,
        });
        
        // CSRF Protection for state-changing requests (Issue #610)
        const csrfCheck = csrfMiddleware(req);
        if (csrfCheck) {
          return csrfCheck;
        }
        
        // Admin endpoint authentication (Issue #519)
        if (path.startsWith('/api/v1/admin/')) {
          if (!checkAdminAuth(req)) {
            logger.warn('Admin auth failed', { path, ip: getClientIP(req) });
            return NextResponse.json(
              { error: 'Unauthorized', code: 'ADMIN_AUTH_REQUIRED' },
              { status: 401 }
            );
          }
        }
        
        // Issue #60 / #287: Apply per-API-key rate limiting for all API routes.
        // Tries Redis first; falls back to in-memory when Redis is unavailable.
        // Bypassed automatically in tests (NODE_ENV=test) and via explicit
        // operator opt-out (ENABLE_RATE_LIMIT=false).
        const rateLimitCheck = isRateLimitingEnabled()
          ? await applyRateLimit(req, path)
          : { limited: false, result: null as any, source: 'disabled' };

        // If rate limited, return 429 response
        if (rateLimitCheck.limited && rateLimitCheck.result) {
          const result = rateLimitCheck.result;
          logger.warn('Rate limit exceeded', {
            path,
            method: req.method,
            ip: getClientIP(req),
          });

          const response = NextResponse.json(
            {
              error: 'Too Many Requests',
              code: 'RATE_LIMIT_EXCEEDED',
              message: `Rate limit exceeded. Try again in ${result.retryAfter} seconds.`,
              requestId,
            },
            { status: 429 }
          );

          // Add rate limit headers
          const headers = createRateLimitHeaders(result);
          Object.entries(headers).forEach(([key, value]) => {
            response.headers.set(key, value);
          });

          if (rateLimitCheck.source) {
            response.headers.set('X-RateLimit-Source', rateLimitCheck.source);
          }
          response.headers.set('x-request-id', requestId);
          return handleCORS(req, response);
        }

        // Issue #459: per-request nonce so Next.js can mark its inline scripts
        // and client components (e.g. next-themes) as trusted under a strict
        // script-src policy. The nonce is forwarded to server components via a
        // request header so the root layout can pass it to ThemeProvider.
        const nonce = generateNonce();
        const requestHeaders = new Headers(req.headers);
        requestHeaders.set('x-nonce', nonce);

        // Continue to route handler with the nonce attached to the request
        const response = NextResponse.next({
          request: {
            headers: requestHeaders,
          },
        });

        // Add security headers
        Object.entries(SECURITY_HEADERS).forEach(([key, value]) => {
          response.headers.set(key, value);
        });
        response.headers.set('Content-Security-Policy', buildCspHeader(nonce));

        // Add request ID
        response.headers.set('x-request-id', requestId);

        // Add API version headers
        addVersionHeaders(response, apiVersion);

        // Add rate limit headers if this was an API request
        if (rateLimitCheck.result) {
          const headers = createRateLimitHeaders(rateLimitCheck.result);
          Object.entries(headers).forEach(([key, value]) => {
            response.headers.set(key, value);
          });
          // Expose which backend served the rate-limit decision (#287)
          if (rateLimitCheck.source) {
            response.headers.set('X-RateLimit-Source', rateLimitCheck.source);
          }
        }

        // Remove X-Powered-By
        response.headers.delete('X-Powered-By');

        // Structured request log (JSON line) for every API route
        logApiRequest(req, response, startTime, requestId);

        return handleCORS(req, response);
      } catch (error) {
        logger.error('Middleware error', error as Error, {
          path,
          method: req.method,
        });

        const response = NextResponse.json(
          {
            error: 'Internal server error',
            code: 'INTERNAL_ERROR',
            requestId,
          },
          { status: 500 }
        );

        response.headers.set('x-request-id', requestId);
        return response;
      }
    }
  );
}

// =============================================================================
// Config
// =============================================================================

export const config = {
  matcher: [
    /*
     * Match all request paths except:
     * - _next/static (static files)
     * - _next/image (image optimization)
     * - favicon.ico
     */
    '/((?!_next/static|_next/image|favicon.ico).*)',
  ],
};
