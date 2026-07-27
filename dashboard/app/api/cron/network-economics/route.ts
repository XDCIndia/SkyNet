import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { queryAll } from '@/lib/db';
import {
  buildDailyEconomicsReport,
  fetchXdcMarketChart,
  type DailyChainRow,
  type MarketChartPoint,
} from '@/lib/network-economics';

export const dynamic = 'force-dynamic';

/** XDC mainnet (51 = apothem) — matches lib/chain-indexer.ts INDEXED_CHAIN_IDS. */
const DEFAULT_CHAIN_ID = 50;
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

/** Operator-configured share of fees treated as burned (0..1, default 0). */
function burnFractionFromEnv(): number {
  const raw = parseFloat(process.env.XDC_FEE_BURN_FRACTION ?? '');
  if (!Number.isFinite(raw)) return 0;
  return Math.min(1, Math.max(0, raw));
}

/** Roll market-chart points up to one row per UTC day (last point wins). */
function rollupMarketChartByDay(points: MarketChartPoint[]) {
  const byDay = new Map<string, MarketChartPoint>();
  for (const point of points) {
    byDay.set(new Date(point.time).toISOString().slice(0, 10), point);
  }
  return Array.from(byDay.entries()).map(([day, point]) => ({ day, point }));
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
    const chainId = Number.isFinite(chainParam) ? chainParam : DEFAULT_CHAIN_ID;

    // 1. Market feed → skynet.xdc_price_daily.
    const marketPoints = await fetchXdcMarketChart(days);
    if (marketPoints.length === 0) {
      console.warn('[NetworkEconomics] CoinGecko returned no usable price points');
      return NextResponse.json(
        { error: 'No usable price points in the CoinGecko payload' },
        { status: 502 }
      );
    }
    const priceByDay = rollupMarketChartByDay(marketPoints);
    for (const { day, point } of priceByDay) {
      await queryAll(
        `INSERT INTO skynet.xdc_price_daily
           (price_day, price_usd, market_cap_usd, volume_24h_usd, source)
         VALUES ($1, $2, $3, $4, 'coingecko')
         ON CONFLICT (price_day) DO UPDATE SET
           price_usd = EXCLUDED.price_usd,
           market_cap_usd = EXCLUDED.market_cap_usd,
           volume_24h_usd = EXCLUDED.volume_24h_usd,
           source = EXCLUDED.source,
           snapshot_at = NOW()`,
        [day, point.priceUsd, point.marketCapUsd, point.volumeUsd]
      );
    }

    // 2. Chain rollups → skynet.network_economics_daily.
    const chainDays = await queryAll(
      `SELECT
         TO_CHAR(timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD') as day,
         COUNT(*)::int as "blockCount",
         COALESCE(SUM(tx_count), 0)::bigint as "txCount",
         COALESCE(SUM(gas_used), 0)::float8 as "gasUsed",
         MIN(number)::int as "firstBlock",
         MAX(number)::int as "lastBlock"
       FROM skynet.chain_blocks
       WHERE chain_id = $1
         AND timestamp IS NOT NULL
         AND timestamp > NOW() - $2::interval
       GROUP BY 1
       ORDER BY 1`,
      [chainId, `${days} days`]
    );

    const gasPriceByDay = await queryAll(
      `SELECT
         TO_CHAR(collected_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') as day,
         AVG((metrics->>'gasPrice')::numeric)::float8 as "avgGasPriceGwei"
       FROM skynet.node_metrics
       WHERE collected_at > NOW() - $1::interval
         AND (metrics->>'gasPrice')::numeric > 0
       GROUP BY 1
       ORDER BY 1`,
      [`${days} days`]
    );

    // Epoch rewards attributed to the day of the epoch checkpoint block
    // (checkpoint_block = epoch * 900, migration 117). Rewards whose
    // checkpoint block is not indexed are skipped rather than misdated.
    const rewardsByDay = await queryAll(
      `SELECT
         TO_CHAR(b.timestamp AT TIME ZONE 'UTC', 'YYYY-MM-DD') as day,
         SUM(r.reward_wei)::text as "rewardWei"
       FROM skynet.reward_ledger r
       JOIN skynet.chain_blocks b
         ON b.chain_id = $1 AND b.number = r.checkpoint_block
       WHERE b.timestamp IS NOT NULL
         AND b.timestamp > NOW() - $2::interval
       GROUP BY 1
       ORDER BY 1`,
      [chainId, `${days} days`]
    );

    const economics = buildDailyEconomicsReport({
      days: (chainDays as any[]).map(
        (row): DailyChainRow => ({
          day: row.day,
          blockCount: Number(row.blockCount) || 0,
          txCount: Number(row.txCount) || 0,
          gasUsed: Number(row.gasUsed) || 0,
          firstBlock: row.firstBlock != null ? Number(row.firstBlock) : null,
          lastBlock: row.lastBlock != null ? Number(row.lastBlock) : null,
        })
      ),
      rewardsByDay: (rewardsByDay as any[]).map((row) => ({
        day: row.day,
        rewardWei: String(row.rewardWei ?? '0'),
      })),
      avgGasPriceByDay: (gasPriceByDay as any[]).map((row) => ({
        day: row.day,
        avgGasPriceGwei: Number(row.avgGasPriceGwei),
      })),
      priceByDay: priceByDay.map(({ day, point }) => ({ day, priceUsd: point.priceUsd })),
      burnFraction: burnFractionFromEnv(),
    });

    for (const row of economics) {
      await queryAll(
        `INSERT INTO skynet.network_economics_daily
           (day, epoch_start, epoch_end, block_count, tx_count, gas_used,
            avg_gas_price_gwei, fees_xdc, fees_usd, rewards_xdc, rewards_usd,
            burned_xdc, burned_usd, net_issuance_xdc, price_usd)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         ON CONFLICT (day) DO UPDATE SET
           epoch_start = EXCLUDED.epoch_start,
           epoch_end = EXCLUDED.epoch_end,
           block_count = EXCLUDED.block_count,
           tx_count = EXCLUDED.tx_count,
           gas_used = EXCLUDED.gas_used,
           avg_gas_price_gwei = EXCLUDED.avg_gas_price_gwei,
           fees_xdc = EXCLUDED.fees_xdc,
           fees_usd = EXCLUDED.fees_usd,
           rewards_xdc = EXCLUDED.rewards_xdc,
           rewards_usd = EXCLUDED.rewards_usd,
           burned_xdc = EXCLUDED.burned_xdc,
           burned_usd = EXCLUDED.burned_usd,
           net_issuance_xdc = EXCLUDED.net_issuance_xdc,
           price_usd = EXCLUDED.price_usd,
           computed_at = NOW()`,
        [
          row.day,
          row.epochStart,
          row.epochEnd,
          row.blockCount,
          row.txCount,
          row.gasUsed,
          row.avgGasPriceGwei,
          row.feesXdc,
          row.feesUsd,
          row.rewardsXdc,
          row.rewardsUsd,
          row.burnedXdc,
          row.burnedUsd,
          row.netIssuanceXdc,
          row.priceUsd,
        ]
      );
    }

    return NextResponse.json({
      success: true,
      chainId,
      days,
      priceDays: priceByDay.length,
      economicsDays: economics.length,
    });
  } catch (error: any) {
    console.error('[NetworkEconomics] error:', error);
    return NextResponse.json(
      { error: 'Internal server error', details: error.message },
      { status: 500 }
    );
  }
}
