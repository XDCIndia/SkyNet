import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { z } from 'zod';

const PeerFundamentalsQuerySchema = z.object({
  range: z.enum(['7d', '30d', '90d']).default('30d'),
});

const RANGE_INTERVAL: Record<'7d' | '30d' | '90d', string> = {
  '7d': '7 days',
  '30d': '30 days',
  '90d': '90 days',
};

/**
 * GET /api/v1/analytics/peer-fundamentals
 *
 * Historical peer-chain comparables series (issue #678) built from the daily
 * snapshots ingested by /api/cron/peer-fundamentals into
 * skynet.peer_chain_fundamentals (migration 195). Returns the TVL timeseries
 * per chain plus the latest-day comparables (rank, share of peer TVL, ratio
 * vs the median peer).
 */
async function getHandler(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const params = PeerFundamentalsQuerySchema.parse({
    range: searchParams.get('range') || '30d',
  });

  const timeseries = await queryAll(
    `SELECT
       snapshot_day::text as day,
       chain,
       tvl_usd::float as "tvlUsd",
       tvl_rank as "rank",
       share_of_peer_tvl::float as "shareOfPeerTvl",
       tvl_vs_median::float as "tvlVsMedian"
     FROM skynet.peer_chain_fundamentals
     WHERE snapshot_day > CURRENT_DATE - $1::interval
     ORDER BY snapshot_day ASC, tvl_rank ASC`,
    [RANGE_INTERVAL[params.range]]
  );

  const latestDay = (timeseries[timeseries.length - 1] as any)?.day ?? null;
  const latest = latestDay
    ? timeseries.filter((row: any) => row.day === latestDay)
    : [];

  return NextResponse.json({
    success: true,
    data: {
      range: params.range,
      timeseries,
      summary: {
        latestDay,
        chains: latest.length,
        comparables: latest,
      },
    },
  });
}

export const GET = withErrorHandling(getHandler);
