import { NextRequest, NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

import { queryAll } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { buildDecentralizationReport } from '@/lib/decentralization';
import {
  collectDecentralizationInputs,
  trendPointFromRow,
  type DecentralizationTrendPoint,
} from '@/lib/decentralization-db';
import { getSanctionsScreeningStat } from '@/lib/sanctions-screening';

const DEFAULT_DAYS = 30;
const MAX_DAYS = 365;

/**
 * GET /api/v1/network/decentralization?days=30
 *
 * Network Decentralization Index (issue #434): stake-weighted Nakamoto
 * coefficient, stake Gini, geo/ISP concentration (HHI over unique peers),
 * client diversity and a composite censorship-resistance score, plus a
 * historical trend from the daily decentralization_snapshots rollup
 * (migration 153) and the sanctions-screening transparency stat (issue
 * #669, migration 203). Aggregated network data (no per-node identifiers
 * beyond top masternode stake holders), so dashboard read requests are
 * allowed like /api/v1/network/health.
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { searchParams } = new URL(request.url);
    const daysParam = Number(searchParams.get('days') ?? DEFAULT_DAYS);
    const days = Number.isFinite(daysParam)
      ? Math.min(MAX_DAYS, Math.max(1, Math.floor(daysParam)))
      : DEFAULT_DAYS;

    const inputs = await collectDecentralizationInputs();
    const report = buildDecentralizationReport(inputs);

    // Historical trend from the daily rollup. Degrade gracefully when the
    // migration hasn't been applied yet: report still returns, history empty.
    let history: DecentralizationTrendPoint[] = [];
    let historyAvailable = true;
    try {
      const rows = await queryAll(
        `SELECT snapshot_day, masternode_count, nakamoto_coefficient,
                supermajority_coefficient, stake_gini, geo_hhi, asn_hhi,
                dominant_client, dominant_client_share, censorship_score
         FROM skynet.decentralization_snapshots
         WHERE snapshot_day >= CURRENT_DATE - ($1::int - 1)
         ORDER BY snapshot_day ASC`,
        [days]
      );
      history = (rows as any[]).map(trendPointFromRow);
    } catch (err: any) {
      if (err?.code === '42P01') {
        historyAvailable = false; // undefined_table — migration not applied yet
      } else {
        throw err;
      }
    }

    // Sanctions-screening transparency stat (issue #669): last screening
    // time and active flagged counts from migration 203. Never throws —
    // degrades to storageReady=false when the migration is missing.
    const sanctionsScreening = await getSanctionsScreeningStat();

    return NextResponse.json(
      {
        success: true,
        data: {
          ...report,
          historyAvailable,
          history,
          sanctionsScreening,
        },
      },
      { headers: { 'Cache-Control': 'public, s-maxage=60' } }
    );
  } catch (error: any) {
    console.error('Error building decentralization report:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to build decentralization report' },
      { status: 500 }
    );
  }
}
