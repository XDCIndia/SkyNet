import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { runDecentralizationSnapshot } from '@/lib/cron-tasks';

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

    const report = await runDecentralizationSnapshot();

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
