import { NextRequest, NextResponse } from 'next/server';
import { fetchMasternodeData, weiToXDC, type MasternodeInfo } from '@/lib/masternode';
import { scoreValidators, type ValidatorScore } from '@/services/scoring-engine';

export const dynamic = 'force-dynamic';

interface PerformanceSummary {
  nodeId: string;
  score: number; // composite performance score, 0..1
  grade: string; // A-F
  syncScore: number;
  peerScore: number;
  uptimeScore: number;
  resourceScore: number | null;
}

interface LeaderboardEntry extends MasternodeInfo {
  rank: number;
  performance: PerformanceSummary | null;
}

function toPerformance(score: ValidatorScore): PerformanceSummary {
  return {
    nodeId: score.nodeId,
    score: score.composite,
    grade: score.grade,
    syncScore: score.syncScore,
    peerScore: score.peerScore,
    uptimeScore: score.uptimeScore,
    resourceScore: score.resourceScore,
  };
}

/**
 * GET /api/v1/validators/leaderboard
 * Merged validator leaderboard: on-chain masternode data (stake, status,
 * owner) joined with performance grades from the scoring engine, aligned by
 * coinbase address. Validators without a registered node get
 * `performance: null` so the UI can show an "untracked" badge.
 *
 * Query params: network (default 'mainnet')
 */
export async function GET(request: NextRequest) {
  try {
    const network = request.nextUrl.searchParams.get('network') ?? 'mainnet';

    const data = await fetchMasternodeData(undefined, network);

    // Score every on-chain address in one batch. Scoring failures must not
    // take down the on-chain dataset — degrade to performance: null.
    let scores: Map<string, ValidatorScore> = new Map();
    let scoringAvailable = true;
    try {
      const addresses = [...data.masternodes, ...data.standbynodes, ...data.penalized]
        .map(m => m.address);
      scores = await scoreValidators(addresses, network);
    } catch (err) {
      scoringAvailable = false;
      console.error('Scoring engine unavailable, serving on-chain data only:', err);
    }

    let rank = 1;
    const withRank = (list: MasternodeInfo[]): LeaderboardEntry[] =>
      list.map(m => ({
        ...m,
        rank: rank++,
        performance: scores.has(m.address.toLowerCase())
          ? toPerformance(scores.get(m.address.toLowerCase())!)
          : null,
      }));

    return NextResponse.json({
      success: true,
      data: {
        epoch: data.epoch,
        round: data.round,
        blockNumber: data.blockNumber,
        masternodes: withRank(data.masternodes),
        standbynodes: withRank(data.standbynodes),
        penalized: withRank(data.penalized),
        totalStaked: weiToXDC(data.totalStaked),
        nakamotoCoefficient: data.nakamotoCoefficient,
        scoringAvailable,
      },
      timestamp: new Date().toISOString(),
    }, {
      headers: {
        'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=30',
      },
    });
  } catch (error: any) {
    console.error('Error fetching validator leaderboard:', error);

    return NextResponse.json(
      {
        success: false,
        error: 'Failed to fetch validator leaderboard',
        message: error.message,
      },
      { status: 500 }
    );
  }
}
