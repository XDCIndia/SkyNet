import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { fetchMasternodeData } from '@/lib/masternode';
import { EPOCHS_PER_YEAR, REQUIRED_STAKE_XDC, fetchEstimatedApy } from '@/lib/epoch-reward-source';
import { estimateRewards } from '@/lib/rewards-calculator';
import { getXdcPriceQuote } from '@/lib/reward-ledger';

export const dynamic = 'force-dynamic';

// #1147: query params arrive as strings; coerce then bound-check.
const querySchema = z.object({
  stake: z.coerce.number().finite().min(0).max(1_000_000_000).default(REQUIRED_STAKE_XDC),
  signingRate: z.coerce.number().finite().min(0).max(1).default(1),
  commissionPct: z.coerce.number().finite().min(0).max(100).default(0),
});

const ESTIMATE_NOTE =
  'Estimate only. Based on the last completed epoch reward split evenly across active masternodes; actual rewards vary with epoch rewards, signing, penalties, commission terms and price.';

/**
 * GET /api/v1/masternodes/calculator?stake=&signingRate=&commissionPct=
 * Rewards estimate from the cached epoch reward (no extra RPC calls beyond
 * the shared 30-min epoch-reward cache). 400 on invalid input.
 */
export async function GET(request: NextRequest) {
  const raw = Object.fromEntries(request.nextUrl.searchParams);
  const parsed = querySchema.safeParse(raw);
  if (!parsed.success) {
    return NextResponse.json(
      { success: false, error: 'Invalid parameters', issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) },
      { status: 400 }
    );
  }
  try {
    const data = await fetchMasternodeData();
    const source = await fetchEstimatedApy(data.blockNumber);
    if (!source) {
      return NextResponse.json(
        { success: false, error: 'Epoch reward data unavailable' },
        { status: 503 }
      );
    }
    const activeMasternodes = data.masternodes.length;
    const epochReward = source.avgRewardXdc * activeMasternodes;
    const price = await getXdcPriceQuote();
    const estimate = estimateRewards({
      ...parsed.data,
      epochReward,
      activeMasternodes,
      epochsPerYear: EPOCHS_PER_YEAR,
      xdcUsd: price.priceUsd,
    });
    return NextResponse.json(
      {
        success: true,
        data: {
          inputs: parsed.data,
          estimate,
          source: {
            epoch: source.epoch,
            epochRewardXdc: epochReward,
            activeMasternodes,
            epochsPerYear: EPOCHS_PER_YEAR,
            xdcUsd: price.priceUsd,
            priceSource: price.source,
          },
          isEstimate: true,
          note: ESTIMATE_NOTE,
        },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=60' } }
    );
  } catch (error) {
    console.error('Error computing rewards estimate:', error);
    return NextResponse.json({ success: false, error: 'Failed to compute rewards estimate' }, { status: 500 });
  }
}
