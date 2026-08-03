import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import {
  collectLatestEpochPerformance,
  backfillEpochPerformance,
} from '@/services/validator-performance-collector';

export const dynamic = 'force-dynamic';

function isAuthorized(request: NextRequest): boolean {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return false;
  const authHeader = request.headers.get('authorization');
  const expected = `Bearer ${cronSecret}`;
  const authBuf = Buffer.from(authHeader ?? '');
  const expectedBuf = Buffer.from(expected);
  return authBuf.length === expectedBuf.length && crypto.timingSafeEqual(authBuf, expectedBuf);
}

/**
 * POST /api/cron/validator-performance
 *
 * Idempotent cron job that populates the XDPoS 2.0 consensus-metric tables
 * consumed by the public scorecard and war-room UI (Issue #1074):
 *   - skynet.validator_performance
 *   - skynet.consensus_health
 *   - skynet.gap_blocks (best-effort)
 *
 * By default scores the most recently completed epoch.
 *
 * Query params:
 *   ?from_epoch=N&to_epoch=M  — backfill an inclusive epoch range
 *   ?network=mainnet|apothem   — default mainnet
 *
 * Configure external cron to call every ~15-30 minutes:
 *   curl -X POST https://skynet.xdcindia.com/api/cron/validator-performance \
 *     -H "Authorization: Bearer $CRON_SECRET"
 */
export async function POST(request: NextRequest) {
  try {
    if (!process.env.CRON_SECRET) {
      return NextResponse.json({ error: 'Cron not configured' }, { status: 503 });
    }
    if (!isAuthorized(request)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const network = searchParams.get('network') ?? 'mainnet';
    const fromEpoch = searchParams.get('from_epoch');
    const toEpoch = searchParams.get('to_epoch');

    if (fromEpoch && toEpoch) {
      const fromN = parseInt(fromEpoch, 10);
      const toN = parseInt(toEpoch, 10);
      if (!Number.isFinite(fromN) || !Number.isFinite(toN) || fromN > toN) {
        return NextResponse.json({ error: 'Invalid epoch range' }, { status: 400 });
      }

      const results = await backfillEpochPerformance(fromN, toN, network);
      return NextResponse.json({
        success: true,
        mode: 'backfill',
        processed: results.length,
        results,
      });
    }

    const result = await collectLatestEpochPerformance(network);
    return NextResponse.json({
      success: true,
      mode: 'latest',
      result,
    });
  } catch (error) {
    console.error('[Cron/ValidatorPerformance] Failed:', (error as Error).message);
    return NextResponse.json(
      { success: false, error: (error as Error).message },
      { status: 500 }
    );
  }
}
