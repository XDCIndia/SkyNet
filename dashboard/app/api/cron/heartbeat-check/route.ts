/**
 * Cron endpoint: heartbeat dead-man's-switch evaluation — Issue #694
 *
 * Runs checkHeartbeatMonitors(): raises a deduped critical alert for every
 * monitor whose ping is overdue (or never arrived) and resolves alerts for
 * recovered/disabled monitors. Configure an external cron to call this every
 * few minutes, e.g. with a five-minute crontab entry:
 *
 *   curl -X POST https://<skynet-host>/api/cron/heartbeat-check \
 *     -H "Authorization: Bearer $CRON_SECRET"
 */

import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { checkHeartbeatMonitors } from '@/lib/heartbeat-monitors';

function isAuthorized(request: NextRequest): boolean {
  // Fail closed when unset (#536 pattern): `Bearer ${undefined}` must never
  // authenticate.
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return false;
  const authBuf = Buffer.from(request.headers.get('authorization') ?? '');
  const expectedBuf = Buffer.from(`Bearer ${cronSecret}`);
  return authBuf.length === expectedBuf.length && crypto.timingSafeEqual(authBuf, expectedBuf);
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!process.env.CRON_SECRET) {
    console.error('[Cron HeartbeatCheck] CRON_SECRET not configured — refusing to run');
    return NextResponse.json({ error: 'Cron not configured' }, { status: 503 });
  }
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const alerting = await checkHeartbeatMonitors();
    return NextResponse.json({
      success: true,
      alerting,
      checkedAt: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('[Cron HeartbeatCheck Error]', error);
    return NextResponse.json(
      { error: 'Internal server error', details: error.message },
      { status: 500 }
    );
  }
}
