import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { runDeveloperActivity } from '@/lib/cron-tasks';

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
 * POST /api/cron/developer-activity
 *
 * Daily rollup for the developer-activity tracker (issue #757): scans commits
 * across the XDC organization GitHub repos over the trailing 24h and upserts
 * one row per day into skynet.developer_activity_snapshots (migration 168).
 * Idempotent within a day (ON CONFLICT on the snapshot_day unique key), so a
 * repeated call the same day just refreshes values.
 *
 * Configure external cron to call daily:
 * curl -X POST https://xdc.openscan.ai/api/cron/developer-activity \
 *   -H "Authorization: Bearer $CRON_SECRET"
 */
export async function POST(request: NextRequest) {
  try {
    if (!process.env.CRON_SECRET) {
      console.error('[DeveloperActivity] CRON_SECRET not configured — refusing to run');
      return NextResponse.json({ error: 'Cron not configured' }, { status: 503 });
    }
    if (!isAuthorized(request)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { summary, since } = await runDeveloperActivity();

    return NextResponse.json({
      success: true,
      org: summary.org,
      commits: summary.commits,
      activeDevelopers: summary.activeDevelopers,
      reposTracked: summary.reposTracked,
      reposActive: summary.reposActive,
      since,
    });
  } catch (error: any) {
    console.error('[DeveloperActivity] error:', error);
    return NextResponse.json(
      { error: 'Internal server error', details: error.message },
      { status: 500 }
    );
  }
}
