/**
 * GET /api/v1/health
 *
 * Comprehensive health endpoint — no auth required.
 * Load balancers, UptimeRobot, Prometheus blackbox, and CI smoke-tests
 * all hit this unauthenticated.
 *
 * Response shape:
 *   { "status": "ok"|"degraded"|"down",
 *     "checks": { "db":{...}, "ws":{...}, "jobs":{...} },
 *     "version": "<git-sha>",
 *     "uptime": <seconds> }
 *
 * HTTP codes:
 *   200 → ok
 *   503 → degraded
 *   500 → down (DB unreachable)
 */
import { NextResponse } from 'next/server';
import { buildHealthPayload } from '@/lib/health';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic'; // never cache; always live
export const runtime = 'nodejs';       // needs net.Socket for WS check

const STATUS_TO_HTTP: Record<string, number> = {
  ok: 200,
  degraded: 503,
  down: 500,
};

export async function GET() {
  try {
    const payload = await buildHealthPayload();
    const httpStatus = STATUS_TO_HTTP[payload.status] ?? 200;

    if (payload.status !== 'ok') {
      logger.warn('Health degraded', { status: payload.status, checks: payload.checks });
    }

    return NextResponse.json(payload, { status: httpStatus });
  } catch (err) {
    logger.error('Health endpoint unhandled error', err as Error);
    return NextResponse.json(
      {
        status: 'down',
        checks: { db: { status: 'fail', detail: String(err) }, ws: { status: 'fail' }, jobs: { status: 'fail' } },
        version: process.env.NEXT_PUBLIC_BUILD_SHA ?? 'unknown',
        uptime: Math.floor(process.uptime()),
      },
      { status: 500 }
    );
  }
}
