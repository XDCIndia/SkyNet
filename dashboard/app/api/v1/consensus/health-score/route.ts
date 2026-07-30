import { NextRequest, NextResponse } from 'next/server';
import { queryOne, queryAll } from '@/lib/db';
import { getCurrentEpoch } from '@/lib/consensus-epoch';
import { getChainConfig, DEFAULT_CHAIN_ID } from '@/lib/chains';
import { PARTICIPATION_QUERY, GAP_BLOCKS_EVER_RECORDED_QUERY, CONSENSUS_HEALTH_EVER_RECORDED_QUERY } from './queries';

export const dynamic = 'force-dynamic';

/**
 * A component the score is built from. `score`/`weightedScore` are `null`
 * when the underlying table has no data to source them from — #850: a
 * missing metric must read as "unmeasured", never silently as a 0 (failing
 * network) or a 100 (perfect network).
 */
interface Component<D> {
  score: number | null;
  /** Nominal design weight (participation 0.4 / qcValidity 0.3 / gapRate 0.3 — always sums to 1). */
  weight: number;
  /**
   * Weight actually applied to overallScore, after excluding unmeasured
   * components and renormalizing the rest back up to 1 (services/scoring-engine.ts's
   * #817 precedent). 0 when this component itself is unmeasured.
   */
  effectiveWeight: number;
  weightedScore: number | null;
  measured: boolean;
  /** Present only when measured is false — why there is no data to score. */
  unmeasuredReason?: string;
  details: D;
}

interface HealthScore {
  /** null only when every component is unmeasured — no signal to score at all. */
  overallScore: number | null;
  status: 'green' | 'yellow' | 'red' | 'unknown';
  /** Sum of nominal weights actually backed by data this call. 1.0 = fully measured. */
  measuredWeight: number;
  components: {
    participation: Component<{
      activeValidators: number;
      totalValidators: number;
      participationPercent: number;
    }>;
    qcValidity: Component<{
      validQCs: number;
      totalQCs: number;
      validityPercent: number;
      avgTimeToQC: number;
    }>;
    gapRate: Component<{
      gapBlocks: number;
      totalBlocks: number;
      gapRatePercent: number;
    }>;
  };
  epoch: number;
  /**
   * #882: direction/change are `null` and `measured` is `false` when
   * skynet.consensus_health has no writer (or too few points in the
   * requested window) to compute a real trend from — the same contract
   * `components.*` already applies, extended here rather than defaulting to
   * a fabricated "stable" off zero data points.
   */
  trend: {
    direction: 'improving' | 'stable' | 'declining' | null;
    change: number | null;
    measured: boolean;
    /** Present only when measured is false — why there is no trend to report. */
    unmeasuredReason?: string;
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

// Below this fraction of measured weight, the honest answer is "we don't
// know", not a score computed from a rump of the components (#850). This
// also guarantees `status` can never read `red` off less than half the
// design weight — a majority-unsourced score is `unknown` instead.
const MIN_MEASURED_WEIGHT_FOR_VERDICT = 0.5;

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

    // #850: current epoch now comes from lib/consensus-epoch.ts, which reads
    // the populated skynet.masternode_snapshots table instead of the always-
    // NULL node_metrics.consensus_epoch (see #835). currentEpochInfo is null
    // only when masternode_snapshots itself has no rows yet (collector down/
    // fresh install) — a real "no data" state, not something to paper over.
    const currentEpochInfo = await getCurrentEpoch();
    const epoch = currentEpochInfo?.epoch ?? 0;

    // --- Participation ---------------------------------------------------
    // #850: sourced from skynet.masternode_snapshots (real, populated),
    // never from node_metrics.block_producer/vote_participation_percent,
    // which are NULL in every row (no writer — same root cause as
    // consensus_epoch and qc_valid). "Participation" is measured against the
    // network's expected active-masternode-set size (chain config,
    // masternodeCount) rather than the full candidate pool (active + standby
    // + penalized): the standby pool is a normal, healthy part of the
    // masternode design, not a participation shortfall, so counting it in
    // the denominator would manufacture a permanent ~30% ceiling on this
    // component the same way the old all-NULL query manufactured a
    // permanent 0.
    const participationMeasured = currentEpochInfo !== null;
    let activeValidators = 0;
    const expectedMasternodeCount = getChainConfig(DEFAULT_CHAIN_ID).masternodeCount;
    if (participationMeasured) {
      const participationRow = await queryOne<{ active_validators: string }>(PARTICIPATION_QUERY, [epoch]);
      activeValidators = parseInt(participationRow?.active_validators || '0', 10);
    }
    const participationPercent = participationMeasured
      ? Math.min(100, (activeValidators / expectedMasternodeCount) * 100)
      : 0;
    const participationScore = participationMeasured ? participationPercent : null;

    // --- QC validity -------------------------------------------------------
    // #850: there is no writer anywhere for qc_valid/qc_signatures — neither
    // skynet.qc_metrics nor the node_metrics fallback ever receive data (the
    // agent never computes a consensus object at all). Do not invent a proxy
    // for "QC validity" out of unrelated data; when both sources are empty,
    // this component is explicitly unmeasured rather than scored 0.
    const qcRow = await queryOne<{ valid_qcs: string; total_qcs: string; avg_time_to_qc: string }>(`
      SELECT
        COUNT(*) FILTER (WHERE qc_valid = true) as valid_qcs,
        COUNT(*) as total_qcs,
        AVG(time_to_qc_ms) as avg_time_to_qc
      FROM skynet.qc_metrics
      WHERE collected_at > NOW() - INTERVAL '1 hour'
    `);

    // Fallback to node_metrics
    const qcFallbackRow = await queryOne<{ valid_qcs: string; total_qcs: string }>(`
      SELECT
        COUNT(*) FILTER (WHERE qc_valid = true) as valid_qcs,
        COUNT(*) FILTER (WHERE qc_valid IS NOT NULL) as total_qcs
      FROM skynet.node_metrics
      WHERE collected_at > NOW() - INTERVAL '1 hour'
        AND qc_valid IS NOT NULL
    `);

    const validQCs = parseInt(qcRow?.valid_qcs || qcFallbackRow?.valid_qcs || '0', 10);
    const totalQCs = parseInt(qcRow?.total_qcs || qcFallbackRow?.total_qcs || '0', 10);
    const avgTimeToQC = parseFloat(qcRow?.avg_time_to_qc || '0');
    const qcMeasured = totalQCs > 0;
    const validityPercent = qcMeasured ? (validQCs / totalQCs) * 100 : 0;
    const qcScore = qcMeasured ? Math.min(validityPercent, 100) : null;

    // --- Gap rate ------------------------------------------------------
    // #850 (post-review correction): skynet.gap_blocks is a documented
    // KNOWN_PRE_EXISTING_GAPS table (__tests__/lib/table-writer-guard.test.ts)
    // — nothing anywhere in the repo has ever written a row to it. A windowed
    // `COUNT(*) ... WHERE detected_at > NOW() - INTERVAL '1 hour'` of 0 is
    // indistinguishable, by itself, from "genuinely zero gaps this hour" —
    // the earlier version of this fix conflated the two and scored a perfect
    // 100 off a table nothing writes to, trading #850's original "absent data
    // read as failure" for its mirror image, "absent data read as
    // perfection". Checking whether the table has EVER held a row (no time
    // window) tells the two apart; once a real writer lands and inserts even
    // one row, an empty *window* on an otherwise-populated table again
    // legitimately means "no gaps recently" with no further code change.
    const gapBlocksEverRecordedRow = await queryOne<{ has_ever_recorded: boolean }>(GAP_BLOCKS_EVER_RECORDED_QUERY);
    const gapBlocksHasWriter = gapBlocksEverRecordedRow?.has_ever_recorded === true;

    const gapRow = await queryOne<{ gap_count: string }>(`
      SELECT COUNT(*) as gap_count
      FROM skynet.gap_blocks
      WHERE detected_at > NOW() - INTERVAL '1 hour'
    `);

    const totalBlocksRow = await queryOne<{ total: string }>(`
      SELECT COUNT(DISTINCT block_height) as total
      FROM skynet.node_metrics
      WHERE block_height IS NOT NULL
        AND collected_at > NOW() - INTERVAL '1 hour'
    `);

    const gapBlocks = parseInt(gapRow?.gap_count || '0', 10);
    const totalBlocks = parseInt(totalBlocksRow?.total || '0', 10);
    // #850: totalBlocks === 0 means the collector saw no blocks at all in the
    // window (e.g. it is down), not that the network is gap-free — treat it
    // as unmeasured rather than the old `/ 1` fallback, which silently read
    // a total telemetry outage as a perfect 100 gap score. gapBlocksHasWriter
    // guards the numerator the same way: no writer ever, ever means unmeasured
    // regardless of what the window says.
    const gapMeasured = gapBlocksHasWriter && totalBlocks > 0;
    const gapRatePercent = gapMeasured ? (gapBlocks / totalBlocks) * 100 : 0;
    const gapScore = gapMeasured ? Math.max(0, 100 - (gapRatePercent * 10)) : null; // Penalize gaps heavily

    // --- Combine: renormalize over measured components (#817 precedent) ---
    const measuredWeight =
      (participationScore !== null ? WEIGHTS.participation : 0) +
      (qcScore !== null ? WEIGHTS.qcValidity : 0) +
      (gapScore !== null ? WEIGHTS.gapRate : 0);

    const effectiveWeight = (nominal: number, score: number | null): number =>
      score === null || measuredWeight === 0 ? 0 : nominal / measuredWeight;

    const participationEffectiveWeight = effectiveWeight(WEIGHTS.participation, participationScore);
    const qcEffectiveWeight = effectiveWeight(WEIGHTS.qcValidity, qcScore);
    const gapEffectiveWeight = effectiveWeight(WEIGHTS.gapRate, gapScore);

    const weightedParticipation = participationScore !== null ? participationScore * participationEffectiveWeight : null;
    const weightedQC = qcScore !== null ? qcScore * qcEffectiveWeight : null;
    const weightedGap = gapScore !== null ? gapScore * gapEffectiveWeight : null;

    const overallScore =
      measuredWeight > 0
        ? Math.round((weightedParticipation ?? 0) + (weightedQC ?? 0) + (weightedGap ?? 0))
        : null;

    // #850: status is only ever red/yellow/green when a majority of the
    // design weight is actually backed by data. Otherwise the honest answer
    // is `unknown` — a health indicator that cannot tell "unhealthy" apart
    // from "unmeasured" is not usable. A genuinely low score computed from a
    // measured majority still reads red (this does not make red unreachable).
    let status: 'green' | 'yellow' | 'red' | 'unknown';
    if (overallScore === null || measuredWeight < MIN_MEASURED_WEIGHT_FOR_VERDICT) {
      status = 'unknown';
    } else if (overallScore >= 80) {
      status = 'green';
    } else if (overallScore >= 50) {
      status = 'yellow';
    } else {
      status = 'red';
    }

    // --- Trend / history ---------------------------------------------------
    // #882: skynet.consensus_health is *also* a documented
    // KNOWN_PRE_EXISTING_GAPS table (__tests__/lib/table-writer-guard.test.ts)
    // — nothing anywhere in the repo has ever written a row to it, so
    // historyRows below is permanently empty in production and the route
    // used to default `trend` to a hardcoded { direction: 'stable', change: 0
    // } off those zero data points — the exact absent-data-read-as-healthy
    // shape #850 fixed for participation/qcValidity/gapRate, just missed for
    // trend (the 7th confirmed instance of this class app-wide). Applying
    // the identical contract here: check whether the table has EVER held a
    // row (no time window, same reasoning as gapBlocksHasWriter above), and
    // only report a real direction/change when there is both a writer and
    // enough history points inside the requested window to compute one.
    const consensusHealthEverRecordedRow = await queryOne<{ has_ever_recorded: boolean }>(CONSENSUS_HEALTH_EVER_RECORDED_QUERY);
    const consensusHealthHasWriter = consensusHealthEverRecordedRow?.has_ever_recorded === true;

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
    const trendMeasured = consensusHealthHasWriter && historyRows.length >= 2;
    let trend: HealthScore['trend'];
    if (trendMeasured) {
      const firstHistoryRow = historyRows[0]!;
      const lastHistoryRow = historyRows[historyRows.length - 1]!;
      const change = lastHistoryRow.score - firstHistoryRow.score;
      trend = {
        direction: change > 5 ? 'improving' : change < -5 ? 'declining' : 'stable',
        change: Math.round(change),
        measured: true
      };
    } else {
      trend = {
        direction: null,
        change: null,
        measured: false,
        unmeasuredReason: !consensusHealthHasWriter
          ? 'no writer for skynet.consensus_health (table has never been populated)'
          : 'fewer than 2 history points in the requested window'
      };
    }

    const health: HealthScore = {
      overallScore,
      status,
      measuredWeight: parseFloat(measuredWeight.toFixed(2)),
      components: {
        participation: {
          score: participationScore === null ? null : Math.round(participationScore),
          weight: WEIGHTS.participation,
          effectiveWeight: participationEffectiveWeight,
          weightedScore: weightedParticipation === null ? null : Math.round(weightedParticipation),
          measured: participationMeasured,
          ...(participationMeasured ? {} : { unmeasuredReason: 'skynet.masternode_snapshots has no rows yet (collector down or fresh install)' }),
          details: {
            activeValidators,
            totalValidators: expectedMasternodeCount,
            participationPercent: parseFloat(participationPercent.toFixed(2))
          }
        },
        qcValidity: {
          score: qcScore === null ? null : Math.round(qcScore),
          weight: WEIGHTS.qcValidity,
          effectiveWeight: qcEffectiveWeight,
          weightedScore: weightedQC === null ? null : Math.round(weightedQC),
          measured: qcMeasured,
          ...(qcMeasured ? {} : { unmeasuredReason: 'no QC data source: skynet.qc_metrics is empty and node_metrics.qc_valid is NULL in every row (no writer)' }),
          details: {
            validQCs,
            totalQCs,
            validityPercent: parseFloat(validityPercent.toFixed(2)),
            avgTimeToQC: Math.round(avgTimeToQC)
          }
        },
        gapRate: {
          score: gapScore === null ? null : Math.round(gapScore),
          weight: WEIGHTS.gapRate,
          effectiveWeight: gapEffectiveWeight,
          weightedScore: weightedGap === null ? null : Math.round(weightedGap),
          measured: gapMeasured,
          ...(gapMeasured
            ? {}
            : {
                unmeasuredReason: !gapBlocksHasWriter
                  ? 'no writer for skynet.gap_blocks (table has never been populated)'
                  : 'no blocks observed in skynet.node_metrics in the last hour'
              }),
          details: {
            gapBlocks,
            totalBlocks,
            gapRatePercent: parseFloat(gapRatePercent.toFixed(2))
          }
        }
      },
      epoch,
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
