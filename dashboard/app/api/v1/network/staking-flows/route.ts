import { NextRequest, NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  MAX_WINDOW_HOURS,
  getChurnAlertThreshold,
  getStakingFlowWindowHours,
} from '@/lib/staking-flows';
import { buildStakingFlowsFromDb } from '@/lib/staking-flows-db';

/**
 * GET /api/v1/network/staking-flows?hours=24
 *
 * Staking-contract flow metrics + masternode churn alerts (issue #675):
 * decoded XDCValidator events (Propose / Vote / Unvote / Resign) from the
 * chain indexer (#679) aggregated over a rolling window into stake
 * inflow/outflow/net-flow metrics, plus a churn assessment (joins/exits)
 * that fires a deduped skynet.alerts row when join+exit churn meets the
 * STAKING_CHURN_ALERT_THRESHOLD. `hours` overrides the window (default
 * STAKING_FLOW_WINDOW_HOURS=24, max 720). Aggregated network data, so
 * dashboard read requests are allowed like
 * /api/v1/network/stake-concentration. Degrades to 200 with
 * available:false when the chain-indexer tables are missing.
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    let windowHours = getStakingFlowWindowHours();
    const hoursParam = request.nextUrl.searchParams.get('hours');
    if (hoursParam != null && hoursParam !== '') {
      const parsed = parseFloat(hoursParam);
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_WINDOW_HOURS) {
        return NextResponse.json(
          { success: false, error: `hours must be a number in (0, ${MAX_WINDOW_HOURS}]` },
          { status: 400 }
        );
      }
      windowHours = parsed;
    }

    let report;
    try {
      report = await buildStakingFlowsFromDb(windowHours, getChurnAlertThreshold());
    } catch (err: any) {
      // 42P01 undefined_table / 42703 undefined_column (chain indexer not
      // migrated yet): metrics are unavailable but the API stays up.
      if (err?.code === '42P01' || err?.code === '42703') {
        return NextResponse.json(
          { success: true, data: { available: false } },
          { headers: { 'Cache-Control': 'public, s-maxage=60' } }
        );
      }
      throw err;
    }

    return NextResponse.json(
      {
        success: true,
        data: {
          available: true,
          ...report,
        },
      },
      { headers: { 'Cache-Control': 'public, s-maxage=60' } }
    );
  } catch (error: any) {
    console.error('Error building staking flow report:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to build staking flow report' },
      { status: 500 }
    );
  }
}
