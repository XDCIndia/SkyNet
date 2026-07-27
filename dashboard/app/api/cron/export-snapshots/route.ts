/**
 * Cron endpoint: daily bulk historical exports — Issue #697
 *
 * Runs runDueSnapshots(), which generates the previous UTC day's CSV
 * snapshot for every exportable dataset (node-health, consensus history),
 * skipping ones that already exist. Pass ?date=yyyy-mm-dd to backfill a
 * specific day. Configure an external cron to call this daily, e.g.:
 *
 *   curl -X POST "https://<skynet-host>/api/cron/export-snapshots" \
 *     -H "Authorization: Bearer $CRON_SECRET"
 *
 * The HistoricalExportScheduler background job runs the same sweep hourly,
 * so this endpoint is a belt-and-suspenders trigger (and the backfill entry
 * point) rather than the only generator.
 */

import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { runDueSnapshots, isValidSnapshotDate } from '@/lib/historical-exports';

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
    console.error('[Cron ExportSnapshots] CRON_SECRET not configured — refusing to run');
    return NextResponse.json({ error: 'Cron not configured' }, { status: 503 });
  }
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const date = request.nextUrl.searchParams.get('date') ?? undefined;
  if (date && !isValidSnapshotDate(date)) {
    return NextResponse.json({ error: 'date must be yyyy-mm-dd' }, { status: 400 });
  }

  try {
    const generated = await runDueSnapshots({ date });
    return NextResponse.json({
      success: true,
      generated: generated.map((s) => ({ dataset: s.dataset, date: s.snapshotDate, rows: s.rowCount })),
      count: generated.length,
      ranAt: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('[Cron ExportSnapshots Error]', error);
    return NextResponse.json(
      { error: 'Internal server error', details: error.message },
      { status: 500 }
    );
  }
}
