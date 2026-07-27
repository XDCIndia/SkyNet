/**
 * GET /api/metrics/prometheus
 *
 * Prometheus scrape endpoint alias for issue #141.
 * Re-uses the same registry as /api/v1/metrics so scrapers can use either
 * path; this path matches the conventional Prometheus /metrics endpoint.
 */

import { NextRequest } from 'next/server';
import { GET as getV1Metrics } from '@/app/api/v1/metrics/route';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest): Promise<Response> {
  return getV1Metrics(request);
}
