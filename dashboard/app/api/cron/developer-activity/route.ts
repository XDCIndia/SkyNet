import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { queryAll } from '@/lib/db';
import {
  collectDeveloperActivity,
  getDeveloperActivityConfig,
} from '@/lib/developer-activity';

export const dynamic = 'force-dynamic';

/** Trailing window summarized per snapshot run. */
const WINDOW_HOURS = 24;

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

    const { org, token } = getDeveloperActivityConfig();
    const since = new Date(Date.now() - WINDOW_HOURS * 60 * 60 * 1000).toISOString();
    const summary = await collectDeveloperActivity(org, since, { token });

    await queryAll(
      `INSERT INTO skynet.developer_activity_snapshots
         (snapshot_day, org, commits, active_developers, repos_tracked, repos_active)
       VALUES (CURRENT_DATE, $1, $2, $3, $4, $5)
       ON CONFLICT (snapshot_day) DO UPDATE SET
         snapshot_at = EXCLUDED.snapshot_at,
         org = EXCLUDED.org,
         commits = EXCLUDED.commits,
         active_developers = EXCLUDED.active_developers,
         repos_tracked = EXCLUDED.repos_tracked,
         repos_active = EXCLUDED.repos_active`,
      [summary.org, summary.commits, summary.activeDevelopers, summary.reposTracked, summary.reposActive]
    );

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
