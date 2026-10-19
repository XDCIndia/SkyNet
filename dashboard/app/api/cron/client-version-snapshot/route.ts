import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { runClientVersionSnapshot } from '@/lib/cron-tasks';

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
 * POST /api/cron/client-version-snapshot
 *
 * Daily rollup for the client version adoption tracker (issue #490): folds
 * the live fleet (v_stats_nodes) into per-(chain, client, version, source)
 * counts and upserts one row per combination into
 * skynet.client_version_snapshots. Idempotent within a day (ON CONFLICT on
 * the snapshot_day unique key), so a repeated call the same day just
 * refreshes counts.
 *
 * Configure external cron to call daily:
 * curl -X POST https://xdc.openscan.ai/api/cron/client-version-snapshot \
 *   -H "Authorization: Bearer $CRON_SECRET"
 */
export async function POST(request: NextRequest) {
  try {
    if (!process.env.CRON_SECRET) {
      console.error('[ClientVersionSnapshot] CRON_SECRET not configured — refusing to run');
      return NextResponse.json({ error: 'Cron not configured' }, { status: 503 });
    }
    if (!isAuthorized(request)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { written, nodesCounted } = await runClientVersionSnapshot();

    return NextResponse.json({
      success: true,
      snapshotsWritten: written,
      nodesCounted,
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('[ClientVersionSnapshot] error:', error);
    return NextResponse.json(
      { error: 'Internal server error', details: error.message },
      { status: 500 }
    );
  }
}
