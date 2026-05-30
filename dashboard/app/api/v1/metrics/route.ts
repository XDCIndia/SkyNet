/**
 * GET /api/v1/metrics
 *
 * Prometheus-format metrics endpoint (#141).
 * Exposes skynet_* histograms and counters defined in lib/metrics.ts,
 * plus Node.js default metrics (heap, GC, event-loop lag).
 *
 * This is a GET endpoint — no CSRF exemption needed.
 * Path chosen to avoid collision with the existing /api/metrics route
 * (which reads FROM an external Prometheus server via lib/prometheus.ts).
 *
 * Security: metrics contain no user PII. In production, restrict access
 * via nginx/ingress to the monitoring CIDR before exposing publicly.
 */

import { NextResponse } from 'next/server';
import { metricsRegistry } from '@/lib/metrics';

export const runtime = 'nodejs'; // prom-client requires Node.js runtime

export async function GET(): Promise<NextResponse> {
  try {
    const [text, contentType] = await Promise.all([
      metricsRegistry.metrics(),
      Promise.resolve(metricsRegistry.contentType),
    ]);

    return new NextResponse(text, {
      status: 200,
      headers: {
        'Content-Type': contentType,
        // Prevent caching — scrapers want fresh data every poll cycle
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    console.error('[/api/v1/metrics] Failed to collect metrics:', err);
    return new NextResponse('# metrics collection error\n', {
      status: 500,
      headers: { 'Content-Type': 'text/plain' },
    });
  }
}
