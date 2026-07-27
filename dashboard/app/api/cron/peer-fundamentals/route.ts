import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { queryAll } from '@/lib/db';
import {
  collectPeerChainFundamentals,
  getPeerChains,
} from '@/lib/defillama';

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
 * POST /api/cron/peer-fundamentals
 *
 * Daily snapshot for the peer-chain comparables tracker (issue #678): pulls
 * chain TVL from DefiLlama, reduces it to comparable fundamentals (rank,
 * share of peer TVL, ratio vs median) for the configured peer set, and
 * upserts one row per chain per day into skynet.peer_chain_fundamentals
 * (migration 195). Idempotent within a day (ON CONFLICT on the
 * (snapshot_day, chain) unique key), so a repeated call the same day just
 * refreshes values.
 *
 * Configure external cron to call daily:
 * curl -X POST https://xdc.openscan.ai/api/cron/peer-fundamentals \
 *   -H "Authorization: Bearer $CRON_SECRET"
 */
export async function POST(request: NextRequest) {
  try {
    if (!process.env.CRON_SECRET) {
      console.error('[PeerFundamentals] CRON_SECRET not configured — refusing to run');
      return NextResponse.json({ error: 'Cron not configured' }, { status: 503 });
    }
    if (!isAuthorized(request)) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const peerChains = getPeerChains();
    const fundamentals = await collectPeerChainFundamentals(peerChains);

    if (fundamentals.length === 0) {
      console.warn('[PeerFundamentals] no peer chains matched the DefiLlama payload');
      return NextResponse.json(
        { error: 'No peer chains matched the DefiLlama payload', peerChains },
        { status: 502 }
      );
    }

    for (const row of fundamentals) {
      await queryAll(
        `INSERT INTO skynet.peer_chain_fundamentals
           (snapshot_day, chain, tvl_usd, tvl_rank, share_of_peer_tvl, tvl_vs_median)
         VALUES (CURRENT_DATE, $1, $2, $3, $4, $5)
         ON CONFLICT (snapshot_day, chain) DO UPDATE SET
           snapshot_at = EXCLUDED.snapshot_at,
           tvl_usd = EXCLUDED.tvl_usd,
           tvl_rank = EXCLUDED.tvl_rank,
           share_of_peer_tvl = EXCLUDED.share_of_peer_tvl,
           tvl_vs_median = EXCLUDED.tvl_vs_median`,
        [row.chain, row.tvl, row.rank, row.shareOfPeerTvl, row.tvlVsMedian]
      );
    }

    return NextResponse.json({
      success: true,
      chains: fundamentals.length,
      peerChains: fundamentals.map((row) => row.chain),
    });
  } catch (error: any) {
    console.error('[PeerFundamentals] error:', error);
    return NextResponse.json(
      { error: 'Internal server error', details: error.message },
      { status: 500 }
    );
  }
}
