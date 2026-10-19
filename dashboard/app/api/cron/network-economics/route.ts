import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { runNetworkEconomics, NETWORK_ECONOMICS_DEFAULT_CHAIN_ID } from '@/lib/cron-tasks';

export const dynamic = 'force-dynamic';

const MAX_LOOKBACK_DAYS = 365;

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
 * POST /api/cron/network-economics
 *
 * Daily ingestion for the network economics dashboard (issue #674):
 *   1. Pulls the XDC/USD market chart from CoinGecko and upserts one row
 *      per day into skynet.xdc_price_daily (migration 200) — this also
 *      backs the USD price overlay toggle on the /analytics health charts.
 *   2. Rolls indexed chain data up into skynet.network_economics_daily:
 *      gas used / tx counts from skynet.chain_blocks (migration 199),
 *      average gas price from skynet.node_metrics samples, epoch rewards
 *      from skynet.reward_ledger (migration 117) attributed to days via the
 *      epoch checkpoint block timestamp, valued in USD at the day's price.
 *
 * Both upserts key on the day, so a repeated call the same day just
 * refreshes values (idempotent). Tolerates missing source tables (indexer
 * or reward ledger not populated yet): days without data are skipped.
 *
 * Query params: ?days=N (lookback, default 30, max 365), ?chain_id=50.
 *
 * Configure external cron to call daily:
 * curl -X POST https://xdc.openscan.ai/api/cron/network-economics \
 *   -H "Authorization: Bearer $CRON_SECRET"
 */
export async function POST(request: NextRequest) {
  try {
    if (!process.env.CRON_SECRET) {
      console.error('[NetworkEconomics] CRON_SECRET not configured — refusing to run');
      return NextResponse.json({ error: 'Cron not configured' }, { status: 503 });
    }
    if (!isAuthorized(request)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const { searchParams } = new URL(request.url);
    const daysParam = parseInt(searchParams.get('days') ?? '30', 10);
    const days = Number.isFinite(daysParam)
      ? Math.min(MAX_LOOKBACK_DAYS, Math.max(1, daysParam))
      : 30;
    const chainParam = parseInt(searchParams.get('chain_id') ?? '', 10);
    const chainId = Number.isFinite(chainParam) ? chainParam : NETWORK_ECONOMICS_DEFAULT_CHAIN_ID;
    const result = await runNetworkEconomics(days, chainId);
    if (!result) {
      console.warn('[NetworkEconomics] CoinGecko returned no usable price points');
      return NextResponse.json(
        { error: 'No usable price points in the CoinGecko payload' },
        { status: 502 }
      );
    }
    const { priceDays, economicsDays } = result;

    return NextResponse.json({
      success: true,
      chainId,
      days,
      priceDays,
      economicsDays,
    });
  } catch (error: any) {
    console.error('[NetworkEconomics] error:', error);
    return NextResponse.json(
      { error: 'Internal server error', details: error.message },
      { status: 500 }
    );
  }
}
