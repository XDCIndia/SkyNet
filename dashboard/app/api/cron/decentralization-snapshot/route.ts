import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { queryAll } from '@/lib/db';
import { buildDecentralizationReport } from '@/lib/decentralization';
import {
  collectDecentralizationInputs,
  SNAPSHOT_COLUMNS,
  snapshotParams,
} from '@/lib/decentralization-db';

export const dynamic = 'force-dynamic';

function isAuthorized(request: NextRequest): boolean {
  // Fail closed when unset — same posture as /api/cron/cleanup (#536).
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return false;
  const authHeader = request.headers.get('authorization');
  const expected = `Bearer ${cronSecret}`;
  const authBuf = Buffer.from(authHeader ?? '');
  const expectedBuf = Buffer.from(expected);
  return authBuf.length === expectedBuf.length && crypto.timingSafeEqual(authBuf, expectedBuf);
}

/**
 * POST /api/cron/decentralization-snapshot
 *
 * Daily rollup for the Network Decentralization Index (issue #434): computes
 * the current decentralization report and upserts one row per day into
 * skynet.decentralization_snapshots (migration 153). Idempotent within a day
 * (ON CONFLICT on the snapshot_day unique key), so a repeated call the same
 * day just refreshes values.
 *
 * Configure external cron to call daily:
 * curl -X POST https://xdc.openscan.ai/api/cron/decentralization-snapshot \
 *   -H "Authorization: Bearer $CRON_SECRET"
 */
export async function POST(request: NextRequest) {
  try {
    if (!process.env.CRON_SECRET) {
      console.error('[DecentralizationSnapshot] CRON_SECRET not configured — refusing to run');
      return NextResponse.json({ error: 'Cron not configured' }, { status: 503 });
    }
    if (!isAuthorized(request)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const inputs = await collectDecentralizationInputs();
    const report = buildDecentralizationReport(inputs);

    // $1..$18 match snapshotParams(); snapshot_day uses CURRENT_DATE.
    const placeholders = snapshotParams(report)
      .map((_, i) => `$${i + 1}`)
      .join(', ');
    await queryAll(
      `INSERT INTO skynet.decentralization_snapshots (${SNAPSHOT_COLUMNS})
       VALUES (CURRENT_DATE, ${placeholders})
       ON CONFLICT (snapshot_day) DO UPDATE SET
         snapshot_at = EXCLUDED.snapshot_at,
         masternode_count = EXCLUDED.masternode_count,
         total_stake_xdc = EXCLUDED.total_stake_xdc,
         nakamoto_coefficient = EXCLUDED.nakamoto_coefficient,
         supermajority_coefficient = EXCLUDED.supermajority_coefficient,
         stake_gini = EXCLUDED.stake_gini,
         geo_hhi = EXCLUDED.geo_hhi,
         geo_top_country = EXCLUDED.geo_top_country,
         geo_top_country_share = EXCLUDED.geo_top_country_share,
         asn_hhi = EXCLUDED.asn_hhi,
         top_asn = EXCLUDED.top_asn,
         top_asn_share = EXCLUDED.top_asn_share,
         client_count = EXCLUDED.client_count,
         dominant_client = EXCLUDED.dominant_client,
         dominant_client_share = EXCLUDED.dominant_client_share,
         censorship_score = EXCLUDED.censorship_score,
         peers_counted = EXCLUDED.peers_counted,
         nodes_counted = EXCLUDED.nodes_counted`,
      snapshotParams(report) as any[]
    );

    return NextResponse.json({
      success: true,
      censorshipScore: report.censorshipResistance.score,
      nakamotoCoefficient: report.stake?.nakamotoCoefficient ?? null,
      peersCounted: report.geo.total,
      nodesCounted: report.clients.totalNodes,
      timestamp: report.generatedAt,
    });
  } catch (error: any) {
    console.error('[DecentralizationSnapshot] error:', error);
    return NextResponse.json(
      { error: 'Internal server error', details: error.message },
      { status: 500 }
    );
  }
}
