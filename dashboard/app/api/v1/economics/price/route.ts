import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { z } from 'zod';

const PriceQuerySchema = z.object({
  range: z.enum(['24h', '7d', '30d', '90d']).default('30d'),
});

const RANGE_INTERVAL: Record<'24h' | '7d' | '30d' | '90d', string> = {
  '24h': '1 day',
  '7d': '7 days',
  '30d': '30 days',
  '90d': '90 days',
};

/**
 * GET /api/v1/economics/price
 *
 * Daily XDC/USD price series (issue #674) from skynet.xdc_price_daily
 * (migration 200), ingested from CoinGecko by /api/cron/network-economics.
 * Backs the toggleable USD price overlay on the /analytics health charts
 * (congestion, stalls, …) so market events can be visually correlated with
 * network incidents.
 */
async function getHandler(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const params = PriceQuerySchema.parse({
    range: searchParams.get('range') || '30d',
  });

  const series = await queryAll(
    `SELECT
       price_day::text as day,
       price_usd::float8 as "priceUsd",
       market_cap_usd::float8 as "marketCapUsd",
       volume_24h_usd::float8 as "volume24hUsd",
       source
     FROM skynet.xdc_price_daily
     WHERE price_day > CURRENT_DATE - $1::interval
     ORDER BY price_day ASC`,
    [RANGE_INTERVAL[params.range]]
  );

  return NextResponse.json({
    success: true,
    data: {
      range: params.range,
      series,
      summary: {
        days: series.length,
        latestDay: (series[series.length - 1] as any)?.day ?? null,
        latestPriceUsd: (series[series.length - 1] as any)?.priceUsd ?? null,
      },
    },
  });
}

export const GET = withErrorHandling(getHandler);
