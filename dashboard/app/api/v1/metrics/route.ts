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
 * Security: metrics expose process internals (heap, GC, event-loop lag) and
 * DB timing, so this endpoint requires the same Bearer API-key auth as the
 * other /api/v1/* routes (see lib/auth.ts). Prometheus scrapers must send
 * `Authorization: Bearer <key>` where <key> is one of the comma-separated
 * API_KEYS env values, e.g.:
 *
 *   scrape_configs:
 *     - job_name: skynet
 *       bearer_token: <api-key>
 *       static_configs:
 *         - targets: ['skynet.xdcindia.com']
 */

import { NextRequest, NextResponse } from 'next/server';
import { metricsRegistry } from '@/lib/metrics';
import { refreshMasternodeMetrics } from '@/lib/masternode-metrics';
import { refreshEmptyBlockGauge } from '@/lib/proposer-empty-blocks';
import { authenticateRequest, unauthorizedResponse, authFailureResponse } from '@/lib/auth';

export const runtime = 'nodejs'; // prom-client requires Node.js runtime

export async function GET(request: NextRequest): Promise<NextResponse> {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }

  try {
    // #1164: xdc_masternode_* series; no-op unless METRICS_MASTERNODE_ENABLED, never throws.
    await refreshMasternodeMetrics();
    await refreshEmptyBlockGauge();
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
