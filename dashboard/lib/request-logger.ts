/**
 * Structured request logger for Next.js API routes.
 *
 * Emits one JSON-line per request so prod logs are grep-able without SSH:
 *
 *   {"timestamp":"…","level":"info","message":"api_request","requestId":"…",
 *    "method":"GET","path":"/api/v1/nodes","status":200,"duration_ms":14,
 *    "userId":"…","nodeId":"…","service":"skynet","version":"0.2.0"}
 *
 * Usage (in any Route Handler):
 *
 *   import { withRequestLog } from '@/lib/request-logger';
 *
 *   export const GET = withRequestLog(async (req) => {
 *     // … handler logic …
 *     return NextResponse.json(data);
 *   });
 *
 * The middleware also works as a higher-order function for route segments
 * that use `params`:
 *
 *   export const GET = withRequestLog(
 *     async (req, ctx) => { ... },
 *     { extractNodeId: true }
 *   );
 */

import { NextRequest, NextResponse } from 'next/server';
import { logger, scrubUrl } from './logger';
import { getCurrentRequestId } from './request-context';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type RouteContext = { params?: Record<string, string> };

type RouteHandler = (
  req: NextRequest,
  ctx?: RouteContext
) => Promise<NextResponse> | NextResponse;

interface LogOptions {
  /** If true, reads x-node-id header and includes it in the log line. */
  extractNodeId?: boolean;
}

// ---------------------------------------------------------------------------
// Header extraction helpers
// ---------------------------------------------------------------------------

function extractUserId(req: NextRequest): string | undefined {
  // Convention: middleware or auth layer writes x-user-id after validation
  return req.headers.get('x-user-id') ?? undefined;
}

function extractNodeId(req: NextRequest): string | undefined {
  return req.headers.get('x-node-id') ?? undefined;
}

// ---------------------------------------------------------------------------
// Core wrapper
// ---------------------------------------------------------------------------

/**
 * Wraps a Next.js route handler and emits a structured JSON log line after
 * each request completes (success or error).
 *
 * Sensitive query parameters are stripped before logging via scrubUrl().
 */
export function withRequestLog(
  handler: RouteHandler,
  options: LogOptions = {}
): RouteHandler {
  return async (req: NextRequest, ctx?: RouteContext) => {
    const start = Date.now();
    const requestId = getCurrentRequestId() ?? req.headers.get('x-request-id') ?? 'unknown';
    const safePath = scrubUrl(req.nextUrl.pathname + req.nextUrl.search);

    let response: NextResponse;
    let didThrow = false;

    try {
      response = await handler(req, ctx);
    } catch (err) {
      didThrow = true;
      const duration = Date.now() - start;
      logger.error('api_request_error', err as Error, {
        requestId,
        method: req.method,
        path: safePath,
        duration_ms: duration,
        ...(options.extractNodeId ? { nodeId: extractNodeId(req) } : {}),
        userId: extractUserId(req),
      });
      // Re-throw so Next.js error handling / Sentry can pick it up
      throw err;
    }

    if (!didThrow) {
      const duration = Date.now() - start;
      const status = response.status;
      const ctx = {
        requestId,
        method: req.method,
        path: safePath,
        status,
        duration_ms: duration,
        ...(options.extractNodeId ? { nodeId: extractNodeId(req) } : {}),
        userId: extractUserId(req),
      };

      if (status >= 500) {
        logger.error('api_request', undefined, ctx);
      } else if (status >= 400) {
        logger.warn('api_request', ctx);
      } else {
        logger.info('api_request', ctx);
      }
    }

    return response!;
  };
}

// ---------------------------------------------------------------------------
// Middleware-level logger (called from middleware.ts for all API routes)
// ---------------------------------------------------------------------------

/**
 * Log-after-response hook to be called at the END of the main middleware,
 * once the route handler has returned. Because Next.js middleware cannot
 * inspect the response body (it only has access to headers), we log what
 * we can from the response object.
 *
 * This is wired into middleware.ts so every /api/* request is covered
 * without per-handler decoration.
 */
export async function logApiRequest(
  req: NextRequest,
  response: NextResponse,
  startTime: number,
  requestId: string
): Promise<void> {
  const path = req.nextUrl.pathname;

  // Only log API routes — skip static assets, Next.js internals
  if (!path.startsWith('/api/')) return;

  const duration = Date.now() - startTime;
  const status = response.status;
  const safePath = scrubUrl(path + req.nextUrl.search);

  // Issue #141: emit prom-client HTTP duration histogram for every API response.
  // Middleware may run in Edge runtime where prom-client is unavailable, so the
  // import is dynamic and failures are swallowed.
  try {
    const { recordRequest } = await import('./metrics');
    recordRequest(path, req.method, status, duration);
  } catch {
    /* metrics are best-effort */
  }

  const ctx = {
    requestId,
    method: req.method,
    path: safePath,
    status,
    duration_ms: duration,
    userId: req.headers.get('x-user-id') ?? undefined,
    nodeId: req.headers.get('x-node-id') ?? undefined,
  };

  if (status >= 500) {
    logger.error('api_request', undefined, ctx);
  } else if (status >= 400) {
    logger.warn('api_request', ctx);
  } else {
    logger.info('api_request', ctx);
  }
}
