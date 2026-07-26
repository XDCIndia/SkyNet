/**
 * Cron endpoint: SLA breach evaluation + scheduled reports — Issue #435
 *
 * Runs evaluateAllSlas() (records breaches to skynet.sla_breaches and
 * raises/resolves deduped alerts) followed by runScheduledReports()
 * (generates due daily/weekly/monthly reports for definitions with a
 * report_schedule). Configure an external cron to call this every few
 * minutes, e.g.:
 *
 *   curl -X POST https://<skynet-host>/api/cron/sla-check \
 *     -H "Authorization: Bearer $CRON_SECRET"
 */

import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { evaluateAllSlas, runScheduledReports } from '@/lib/sla';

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
    console.error('[Cron SlaCheck] CRON_SECRET not configured — refusing to run');
    return NextResponse.json({ error: 'Cron not configured' }, { status: 503 });
  }
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const evaluations = await evaluateAllSlas();
    const reports = await runScheduledReports();
    return NextResponse.json({
      success: true,
      breached: evaluations.filter((e) => e.breached).map((e) => e.slaId),
      evaluated: evaluations.length,
      reportsGenerated: reports.length,
      checkedAt: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('[Cron SlaCheck Error]', error);
    return NextResponse.json(
      { error: 'Internal server error', details: error.message },
      { status: 500 }
    );
  }
}
