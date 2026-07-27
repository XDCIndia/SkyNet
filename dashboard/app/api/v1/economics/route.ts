import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import {
  buildEpochEconomicsReport,
  summarizeEconomics,
  type EconomicsDay,
} from '@/lib/network-economics';
import { z } from 'zod';

const EconomicsQuerySchema = z.object({
  range: z.enum(['7d', '30d', '90d']).default('30d'),
  granularity: z.enum(['daily', 'epoch']).default('daily'),
  chain_id: z.coerce.number().int().positive().default(50),
});

const RANGE_INTERVAL: Record<'7d' | '30d' | '90d', string> = {
  '7d': '7 days',
  '30d': '30 days',
  '90d': '90 days',
};

/** Cap the epoch series so 30d/90d windows stay a sane payload size. */
const MAX_EPOCH_ROWS = 500;

/**
 * GET /api/v1/economics
 *
 * Network fee/revenue economics (issue #674). Daily series comes from
 * skynet.network_economics_daily (migration 200), populated by
 * /api/cron/network-economics: fees per day in XDC and USD, masternode
 * rewards issued vs fees burned, and net issuance. With
 * ?granularity=epoch a per-epoch fee/reward series is computed live from
 * skynet.chain_blocks (migration 199) and skynet.reward_ledger
 * (migration 117), capped at the most recent 500 epochs.
 */
async function getHandler(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const params = EconomicsQuerySchema.parse({
    range: searchParams.get('range') || '30d',
    granularity: searchParams.get('granularity') || 'daily',
    chain_id: searchParams.get('chain_id') || '50',
  });
  const interval = RANGE_INTERVAL[params.range];

  const dailyRows = await queryAll(
    `SELECT
       day::text,
       epoch_start as "epochStart",
       epoch_end as "epochEnd",
       block_count as "blockCount",
       tx_count::float8 as "txCount",
       gas_used::float8 as "gasUsed",
       avg_gas_price_gwei::float8 as "avgGasPriceGwei",
       fees_xdc::float8 as "feesXdc",
       fees_usd::float8 as "feesUsd",
       rewards_xdc::float8 as "rewardsXdc",
       rewards_usd::float8 as "rewardsUsd",
       burned_xdc::float8 as "burnedXdc",
       burned_usd::float8 as "burnedUsd",
       net_issuance_xdc::float8 as "netIssuanceXdc",
       price_usd::float8 as "priceUsd"
     FROM skynet.network_economics_daily
     WHERE day > CURRENT_DATE - $1::interval
     ORDER BY day ASC`,
    [interval]
  );

  const daily = dailyRows as unknown as EconomicsDay[];
  const summary = summarizeEconomics(daily);

  let epochs: unknown[] | undefined;
  if (params.granularity === 'epoch') {
    const blocks = await queryAll(
      `SELECT
         number::float8 as "blockNumber",
         COALESCE(gas_used, 0)::float8 as "gasUsed",
         tx_count as "txCount"
       FROM skynet.chain_blocks
       WHERE chain_id = $1
         AND timestamp IS NOT NULL
         AND timestamp > NOW() - $2::interval
       ORDER BY number ASC`,
      [params.chain_id, interval]
    );

    const rewards = await queryAll(
      `SELECT epoch, SUM(reward_wei)::text as "rewardWei"
       FROM skynet.reward_ledger
       GROUP BY epoch`,
      []
    );

    const gasPrice = await queryAll(
      `SELECT AVG((metrics->>'gasPrice')::numeric)::float8 as "avgGasPriceGwei"
       FROM skynet.node_metrics
       WHERE collected_at > NOW() - $1::interval
         AND (metrics->>'gasPrice')::numeric > 0`,
      [interval]
    );

    const burnRaw = parseFloat(process.env.XDC_FEE_BURN_FRACTION ?? '');
    epochs = buildEpochEconomicsReport({
      blocks: (blocks as any[]).map((b) => ({
        blockNumber: Number(b.blockNumber),
        gasUsed: Number(b.gasUsed) || 0,
        txCount: Number(b.txCount) || 0,
      })),
      rewardsByEpoch: (rewards as any[]).map((r) => ({
        epoch: Number(r.epoch),
        rewardWei: String(r.rewardWei ?? '0'),
      })),
      avgGasPriceGwei:
        (gasPrice[0] as any)?.avgGasPriceGwei != null
          ? Number((gasPrice[0] as any).avgGasPriceGwei)
          : null,
      burnFraction: Number.isFinite(burnRaw) ? Math.min(1, Math.max(0, burnRaw)) : 0,
    }).slice(-MAX_EPOCH_ROWS);
  }

  return NextResponse.json({
    success: true,
    data: {
      range: params.range,
      granularity: params.granularity,
      chainId: params.chain_id,
      daily,
      ...(epochs ? { epochs } : {}),
      summary,
    },
  });
}

export const GET = withErrorHandling(getHandler);
