import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { runSanctionsScreeningScan } from '@/lib/sanctions-screening';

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
 * POST /api/cron/sanctions-screening
 *
 * Scheduled sanctions cross-check (issue #669): screens the current
 * masternode coinbase/owner addresses and fleet peer coinbases against the
 * curated + configured sanctions lists, upserts matches and a run row
 * (skynet.sanctions_screening_*, migration 203), raises deduped alerts and
 * a network banner when a flagged address sits in the validator set, and
 * auto-resolves stale matches. Idempotent — repeated calls just refresh
 * last_seen_at.
 *
 * The in-process SanctionsScreeningMonitor background job runs the same
 * scan on SANCTIONS_SCREENING_INTERVAL_MS; this endpoint exists for
 * operators who prefer external scheduling:
 * curl -X POST https://xdc.openscan.ai/api/cron/sanctions-screening \
 *   -H "Authorization: Bearer $CRON_SECRET"
 */
export async function POST(request: NextRequest) {
  try {
    if (!process.env.CRON_SECRET) {
      console.error('[SanctionsScreening] CRON_SECRET not configured — refusing to run');
      return NextResponse.json({ error: 'Cron not configured' }, { status: 503 });
    }
    if (!isAuthorized(request)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const summary = await runSanctionsScreeningScan();

    return NextResponse.json({
      success: true,
      ...summary,
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('[SanctionsScreening] error:', error);
    return NextResponse.json(
      { error: 'Internal server error', details: error.message },
      { status: 500 }
    );
  }
}
