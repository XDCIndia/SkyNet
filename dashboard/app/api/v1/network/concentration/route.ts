import { NextRequest, NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { buildHostingConcentrationReport } from '@/lib/hosting-concentration';
import { collectHostingInputs } from '@/lib/hosting-concentration-db';

/**
 * GET /api/v1/network/concentration
 *
 * Hosting/ASN concentration analytics (issue #644): per-ASN and
 * per-provider concentration (HHI) across the active fleet (geo-enrich ASN
 * columns, migration 157) and across unique peers (peer_snapshots.asn),
 * with provider normalization and a 0–100 concentration contra-score.
 * Aggregated network data (no per-node identifiers), so dashboard read
 * requests are allowed like /api/v1/network/decentralization. Degrades to
 * 200 with available:false when the ASN enrichment columns are missing.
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
      const inputs = await collectHostingInputs();
      report = buildHostingConcentrationReport(inputs.nodes, inputs.peers);
    } catch (err: any) {
      // 42703 undefined_column (migration 157 not applied) / 42P01
      // undefined_table (peer_snapshots missing): report is unavailable but
      // the API stays up.
      if (err?.code === '42703' || err?.code === '42P01') {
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
    console.error('Error building hosting concentration report:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to build hosting concentration report' },
      { status: 500 }
    );
  }
}
