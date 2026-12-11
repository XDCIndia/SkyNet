/**
 * GET /api/v1/metrics/retention — Issue #681
 *
 * Metric retention lifecycle status: the effective tier configuration (cold
 * tier credentials masked to a boolean), warm-tier rollup coverage
 * (skynet.node_metrics_hourly) and cold-tier export totals
 * (skynet.cold_tier_exports). Warm/cold report `available: false` until
 * migration 198 is applied.
 */

import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { getMetricRetentionStatus, retentionConfigFromEnv } from '@/lib/metric-retention';

export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const status = await getMetricRetentionStatus(query, retentionConfigFromEnv());
    return NextResponse.json(status);
  } catch (error: any) {
    console.error('Error fetching metric retention status:', error);
    return NextResponse.json(
      { error: 'Failed to fetch metric retention status', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
