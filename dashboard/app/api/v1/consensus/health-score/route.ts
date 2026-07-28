import { NextRequest, NextResponse } from 'next/server';
import { queryOne, queryAll } from '@/lib/db';
import { EPOCH_QUERY } from './queries';

export const dynamic = 'force-dynamic';

interface HealthScore {
  overallScore: number;
  status: 'green' | 'yellow' | 'red';
  components: {
    participation: {
      score: number;
      weight: number;
      weightedScore: number;
      details: {
        activeValidators: number;
        totalValidators: number;
        participationPercent: number;
      };
    };
    qcValidity: {
      score: number;
      weight: number;
      weightedScore: number;
      details: {
        validQCs: number;
        totalQCs: number;
        validityPercent: number;
        avgTimeToQC: number;
      };
    };
    gapRate: {
      score: number;
      weight: number;
      weightedScore: number;
      details: {
        gapBlocks: number;
        totalBlocks: number;
        gapRatePercent: number;
      };
    };
  };
  epoch: number;
  trend: {
    direction: 'improving' | 'stable' | 'declining';
    change: number;
  };
  history: {
    timestamp: string;
    score: number;
  }[];
}

const WEIGHTS = {
  participation: 0.4,
  qcValidity: 0.3,
  gapRate: 0.3
};

/**
 * GET /api/v1/consensus/health-score
 * Returns overall consensus health score
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    // Clamp to a sane integer window (1h–7d). This value is interpolated into an
    // INTERVAL literal below, so it must never be attacker-controlled or NaN.
    const historyHours = Math.min(Math.max(parseInt(searchParams.get('history') || '24', 10) || 24, 1), 168);

    // Get current epoch. #820: was `SELECT DISTINCT ... ORDER BY collected_at`,
    // which Postgres rejects outright (ORDER BY expressions must appear in the
    // select list under DISTINCT) — this 500'd on every call. DISTINCT was
    // redundant with LIMIT 1 anyway, so it is simply dropped. Also bounded to
    // the same 1-hour window as the other queries below: node_metrics has
    // ~4.5M rows, and an unbounded/24h-bounded scan for a (currently always-
    // absent) non-null consensus_epoch costs 250-320ms because Postgres must
    // scan every row in range to prove none match; the 1h window keeps it
    // under the index's already-visited range for the rest of this route
    // (~30ms measured against production).
    const epochRow = await queryOne<{ consensus_epoch: number }>(EPOCH_QUERY);
    const currentEpoch = epochRow?.consensus_epoch || 0;

    // Get participation data
    const participationRow = await queryOne(`
      SELECT
        COUNT(DISTINCT CASE WHEN vote_participation_percent > 0 THEN block_producer END) as active_validators,
        COUNT(DISTINCT block_producer) as total_validators,
        AVG(vote_participation_percent) as avg_participation
      FROM skynet.node_metrics
      WHERE consensus_epoch = $1
        AND collected_at > NOW() - INTERVAL '1 hour'
        AND block_producer IS NOT NULL
    `, [currentEpoch]);

    // Get QC validity data
    const qcRow = await queryOne(`
      SELECT
        COUNT(*) FILTER (WHERE qc_valid = true) as valid_qcs,
        COUNT(*) as total_qcs,
        AVG(time_to_qc_ms) as avg_time_to_qc
      FROM skynet.qc_metrics
      WHERE collected_at > NOW() - INTERVAL '1 hour'
    `);

    // Fallback to node_metrics
    const qcFallbackRow = await queryOne(`
      SELECT
        COUNT(*) FILTER (WHERE qc_valid = true) as valid_qcs,
        COUNT(*) FILTER (WHERE qc_valid IS NOT NULL) as total_qcs
      FROM skynet.node_metrics
      WHERE collected_at > NOW() - INTERVAL '1 hour'
        AND qc_valid IS NOT NULL
    `);

    // Get gap block data
    const gapRow = await queryOne(`
      SELECT COUNT(*) as gap_count
      FROM skynet.gap_blocks
      WHERE detected_at > NOW() - INTERVAL '1 hour'
    `);

    const totalBlocksRow = await queryOne(`
      SELECT COUNT(DISTINCT block_height) as total
      FROM skynet.node_metrics
      WHERE block_height IS NOT NULL
        AND collected_at > NOW() - INTERVAL '1 hour'
    `);

    // Calculate participation score
    const activeValidators = parseInt(participationRow?.active_validators || '0');
    const totalValidators = parseInt(participationRow?.total_validators || '1');
    const participationPercent = parseFloat(participationRow?.avg_participation || '0');
    const participationScore = Math.min(participationPercent, 100);

    // Calculate QC validity score
    const validQCs = parseInt(qcRow?.valid_qcs || qcFallbackRow?.valid_qcs || '0');
    const totalQCs = parseInt(qcRow?.total_qcs || qcFallbackRow?.total_qcs || '1');
    const validityPercent = totalQCs > 0 ? (validQCs / totalQCs) * 100 : 0;
    const avgTimeToQC = parseFloat(qcRow?.avg_time_to_qc || '0');
    const qcScore = Math.min(validityPercent, 100);

    // Calculate gap rate score (inverse - lower gap rate is better)
    const gapBlocks = parseInt(gapRow?.gap_count || '0');
    const totalBlocks = parseInt(totalBlocksRow?.total || '1');
    // #820: guard the same "empty window" case as the qcValidity calc above —
    // when no blocks were observed in the last hour (collector down), this was
    // (0/0)*100 = NaN, which JSON.stringify silently turns into `null` for
    // gapRatePercent and poisons overallScore/status via NaN propagation.
    const gapRatePercent = totalBlocks > 0 ? (gapBlocks / totalBlocks) * 100 : 0;
    const gapScore = Math.max(0, 100 - (gapRatePercent * 10)); // Penalize gaps heavily

    // Calculate weighted overall score
    const weightedParticipation = participationScore * WEIGHTS.participation;
    const weightedQC = qcScore * WEIGHTS.qcValidity;
    const weightedGap = gapScore * WEIGHTS.gapRate;
    const overallScore = Math.round(weightedParticipation + weightedQC + weightedGap);

    // Determine status
    let status: 'green' | 'yellow' | 'red' = 'red';
    if (overallScore >= 80) status = 'green';
    else if (overallScore >= 50) status = 'yellow';

    // Get historical scores
    const historyRows = await queryAll<{ timestamp: string; score: number }>(`
      SELECT
        calculated_at as timestamp,
        health_score as score
      FROM skynet.consensus_health
      WHERE calculated_at > NOW() - INTERVAL '${historyHours} hours'
      ORDER BY calculated_at ASC
      LIMIT 100
    `);

    // Calculate trend
    let trend: { direction: 'improving' | 'stable' | 'declining'; change: number } = { direction: 'stable', change: 0 };
    const firstHistoryRow = historyRows[0];
    const lastHistoryRow = historyRows[historyRows.length - 1];
    if (historyRows.length >= 2 && firstHistoryRow && lastHistoryRow) {
      const change = lastHistoryRow.score - firstHistoryRow.score;
      trend = {
        direction: change > 5 ? 'improving' : change < -5 ? 'declining' : 'stable',
        change: Math.round(change)
      };
    }

    const health: HealthScore = {
      overallScore,
      status,
      components: {
        participation: {
          score: Math.round(participationScore),
          weight: WEIGHTS.participation,
          weightedScore: Math.round(weightedParticipation),
          details: {
            activeValidators,
            totalValidators,
            participationPercent: parseFloat(participationPercent.toFixed(2))
          }
        },
        qcValidity: {
          score: Math.round(qcScore),
          weight: WEIGHTS.qcValidity,
          weightedScore: Math.round(weightedQC),
          details: {
            validQCs,
            totalQCs,
            validityPercent: parseFloat(validityPercent.toFixed(2)),
            avgTimeToQC: Math.round(avgTimeToQC)
          }
        },
        gapRate: {
          score: Math.round(gapScore),
          weight: WEIGHTS.gapRate,
          weightedScore: Math.round(weightedGap),
          details: {
            gapBlocks,
            totalBlocks,
            gapRatePercent: parseFloat(gapRatePercent.toFixed(2))
          }
        }
      },
      epoch: currentEpoch,
      trend,
      history: historyRows.map(row => ({
        timestamp: row.timestamp,
        score: row.score
      }))
    };

    return NextResponse.json({
      success: true,
      data: health,
      timestamp: new Date().toISOString()
    }, {
      headers: {
        'Cache-Control': 'public, s-maxage=10, stale-while-revalidate=10'
      }
    });
  } catch (error: any) {
    console.error('Health score error:', error.message);
    return NextResponse.json({
      success: false,
      error: error.message
    }, { status: 500 });
  }
}
