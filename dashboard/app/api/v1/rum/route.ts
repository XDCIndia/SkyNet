/**
 * POST /api/v1/rum
 *
 * Real User Monitoring ingest endpoint (#141).
 * Receives web-vitals metrics (FCP, LCP, CLS, INP, TTFB) from the client
 * via navigator.sendBeacon and logs them as structured JSON.
 *
 * Storage follow-up: persist to a time-series store (InfluxDB / Postgres
 * with TimescaleDB extension). This sprint only logs — that's intentional.
 *
 * No CSRF exemption needed: this is a POST from same-origin sendBeacon
 * with no custom auth header, and the payload is non-sensitive perf data.
 */

import { NextRequest, NextResponse } from 'next/server';
import { logger } from '@/lib/logger';

interface WebVitalPayload {
  name?: string;
  value?: number;
  rating?: 'good' | 'needs-improvement' | 'poor';
  delta?: number;
  id?: string;
  navigationType?: string;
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

    return new NextResponse(null, { status: 204 });
  } catch {
    // sendBeacon payloads can arrive malformed — swallow silently
    return new NextResponse(null, { status: 204 });
  }
}
