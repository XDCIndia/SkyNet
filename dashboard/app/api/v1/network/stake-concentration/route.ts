import { NextRequest, NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { buildStakeConcentrationFromDb } from '@/lib/stake-concentration-db';

/**
 * GET /api/v1/network/stake-concentration
 *
 * Stake-weighted entity concentration analytics (issue #677): masternodes
 * grouped into entities by registration owner address, then HHI, Nakamoto /
 * supermajority coefficients and Gini computed over entity stake shares —
 * one operator running many masternodes counts once, weighted by combined
 * stake. Display names come from the curated entity-label registry (#726).
 * Aggregated network data, so dashboard read requests are allowed like
 * /api/v1/network/decentralization. Degrades to 200 with available:false
 * when the masternode_snapshots table/columns are missing.
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    let report;
    try {
      report = await buildStakeConcentrationFromDb();
    } catch (err: any) {
      // 42P01 undefined_table / 42703 undefined_column (masternode snapshots
      // not migrated yet): report is unavailable but the API stays up.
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
    console.error('Error building stake concentration report:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to build stake concentration report' },
      { status: 500 }
    );
  }
}
