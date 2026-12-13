/**
 * /api/v1/rum — Real User Monitoring.
 *
 * POST (#141, extended by #692): receives web-vitals metrics (FCP, LCP, CLS,
 * INP, TTFB) from the client via navigator.sendBeacon. Originally log-only;
 * #692 also persists each beacon to skynet.rum_events (migration 184) so the
 * /errors dashboard panel can chart real percentiles. Persistence is
 * best-effort — a missing table or DB hiccup still returns 204, the beacon
 * path must never error the client.
 *
 * GET (#692): aggregated percentiles (p50/p75/p95) and rating counts per
 * page + metric over a recent window (?hours=, default 24, max 720).
 * Dashboard read, same posture as the other dashboard GET routes.
 *
 * No CSRF exemption needed: this is a POST from same-origin sendBeacon
 * with no custom auth header, and the payload is non-sensitive perf data.
 */

import { NextRequest, NextResponse } from 'next/server';
import { logger } from '@/lib/logger';
import { withErrorHandling } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { ingestRumEvent, summarizeRum, RUM_METRICS, type RumMetricName } from '@/lib/error-inbox';

interface WebVitalPayload {
  name?: string;
  value?: number;
  rating?: 'good' | 'needs-improvement' | 'poor';
  delta?: number;
  id?: string;
  navigationType?: string;
  page?: string;
  sessionId?: string;
}

export const runtime = 'nodejs';

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const body: WebVitalPayload = await request.json();

    // Validate minimally — drop malformed payloads silently
    if (!body.name || typeof body.value !== 'number') {
      return new NextResponse(null, { status: 204 });
    }

    // Structured log — collected by whatever log aggregator is in use
    // (pm2 → stdout, or Sentry breadcrumb if DSN is set)
    logger.info('[rum]', {
      metric: body.name,
      value: Math.round(body.value * 100) / 100,
      rating: body.rating ?? 'unknown',
      delta: body.delta ?? null,
      id: body.id ?? null,
      navigationType: body.navigationType ?? null,
      userAgent: request.headers.get('user-agent') ?? null,
    });

    // #692: persist for the dashboard RUM panel. Best-effort — failures are
    // logged inside ingestRumEvent's caller path and must not change the 204.
    if (RUM_METRICS.includes(body.name as RumMetricName)) {
      await ingestRumEvent({
        metric: body.name as RumMetricName,
        value: body.value,
        page: body.page ?? '/',
        rating: body.rating ?? null,
        navigation_type: body.navigationType ?? null,
        metric_id: body.id ?? null,
        session_id: body.sessionId ?? null,
        user_agent: request.headers.get('user-agent'),
      }).catch(() => false);
    }

    return new NextResponse(null, { status: 204 });
  } catch {
    // sendBeacon payloads can arrive malformed — swallow silently
    return new NextResponse(null, { status: 204 });
  }
}

async function getHandler(request: NextRequest): Promise<NextResponse> {
  if (!isDashboardReadRequest(request)) {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
  }

  const { searchParams } = new URL(request.url);
  const hoursParam = Number(searchParams.get('hours') ?? '24');
  const hours = Number.isFinite(hoursParam) ? hoursParam : 24;

  const { aggregates, tableMissing } = await summarizeRum(hours);

  return NextResponse.json({
    success: true,
    data: aggregates,
    hours,
    table_missing: tableMissing,
    generated_at: new Date().toISOString(),
  });
}

export const GET = withErrorHandling(getHandler);
