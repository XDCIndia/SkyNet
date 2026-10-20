import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { getCurrentEpoch } from '@/lib/consensus-epoch';
import { analyzeMissedSeals, defaultConsensusInputs, type MissedSealSummary } from '@/lib/consensus-alert-inputs';
import { setMissedSealGauges } from '@/lib/metrics';

export const dynamic = 'force-dynamic';

interface Validator {
  address: string;
  xdcAddress: string;
  status: 'active' | 'standby' | 'penalized';
  rank?: number;
  stake?: string;
  uptimePercent?: number;
  blocksProduced: number;
  blocksExpected: number;
  blockProductionRate: number;
  votesParticipated: number;
  votesExpected: number;
  voteParticipationPercent: number;
  qcContributions: number;
  qcContributionPercent: number;
  missedBlocks: number;
  gapBlocks: number;
  /**
   * #883: skynet.validator_performance is a confirmed no-writer gap table —
   * `null`, never a fabricated `0`, when this validator has no performance
   * row (currently true for every validator; see the table-writer-guard
   * allowlist entry). `0` here would read as "scored, and scored the worst
   * possible" — exactly the #850 defect shape this fixes.
   */
  overallScore: number | null;
  /** false when there is no skynet.validator_performance row for this validator/epoch. */
  measured: boolean;
  /**
   * #1169: consecutive recent epochs with a solo missed seal (network-wide
   * epochs skipped) and the count of solo-miss epochs in the window. `null`
   * (never 0) when skynet.sealing_stats has no row for this validator.
   */
  missedSealStreak: number | null;
  soloMissEpochs: number | null;
  unmeasuredReason?: string;
  lastSeen: string;
}

/**
 * GET /api/v1/consensus/validators
 * Returns validator list with performance metrics
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    // #356 — guard against NaN (non-numeric input) and bind values as $n
    // parameters instead of interpolating them into the SQL text.
    const parsedLimit = parseInt(searchParams.get('limit') || '100', 10);
    const limit = Math.min(Number.isFinite(parsedLimit) ? parsedLimit : 100, 500);
    const filter = searchParams.get('filter') || 'all'; // active, standby, penalized, all
    const parsedEpoch = parseInt(searchParams.get('epoch') || '0', 10); // 0 = current
    const epoch = Number.isFinite(parsedEpoch) ? parsedEpoch : 0;

    // Get current epoch if not specified.
    //
    // #835: this used to run `SELECT DISTINCT consensus_epoch FROM
    // node_metrics ... ORDER BY collected_at DESC` (invalid Postgres — #820
    // fixed the 500 this caused) and, even once valid, always returned
    // nothing: node_metrics.consensus_epoch is NULL in all 4.7M+ rows because
    // the Go agent never computes or sends a consensus_epoch value at all.
    // targetEpoch silently stayed 0, so the masternode_snapshots lookup two
    // queries below (`WHERE epoch = $1`) never matched anything and the
    // endpoint was valid-but-empty. Sourcing the epoch from
    // masternode_snapshots itself — a real, populated table since #811 —
    // fixes both: it's the same table validatorResult already filters by
    // epoch, so this guarantees a match whenever masternode_snapshots has
    // data.
    let targetEpoch = epoch;
    if (targetEpoch === 0) {
      const currentEpoch = await getCurrentEpoch();
      if (currentEpoch) {
        targetEpoch = currentEpoch.epoch;
      }
    }

    // Get validators from masternode_snapshots
    let statusFilter = '';
    const params: any[] = [targetEpoch];
    if (filter !== 'all') {
      params.push(filter);
      statusFilter = `AND status = $${params.length}`;
    }
    params.push(limit);

    const validatorResult = await query(`
      SELECT DISTINCT ON (address)
        address,
        status,
        epoch,
        stake_xdc,
        collected_at
      FROM skynet.masternode_snapshots
      WHERE chain_id = 50 AND epoch = $1 ${statusFilter}
      ORDER BY address, collected_at DESC
      LIMIT $${params.length}
    `, params);

    // Get performance metrics for these validators
    const addresses = validatorResult.rows.map(r => r.address.toLowerCase());
    
    let performanceData: any[] = [];
    if (addresses.length > 0) {
      const perfResult = await query(`
        SELECT DISTINCT ON (address)
          address,
          uptime_percent,
          blocks_produced,
          blocks_expected,
          block_production_rate,
          votes_participated,
          votes_expected,
          vote_participation_percent,
          qc_contributions,
          qc_contribution_percent,
          missed_blocks,
          gap_blocks_created,
          overall_score,
          calculated_at
        FROM skynet.validator_performance
        WHERE address = ANY($1) AND epoch_number = $2
        ORDER BY address, calculated_at DESC
      `, [addresses, targetEpoch]);
      performanceData = perfResult.rows;
    }

    // Merge validator data with performance metrics.
    //
    // #883: skynet.validator_performance is a confirmed no-writer gap table
    // (table-writer-guard.test.ts) — `perf` is `undefined` for every
    // validator right now. The route used to default overallScore to `0`
    // in that case (`perf?.overall_score || 0`), which read as "measured and
    // scored worst possible" for every single validator — the #850 defect
    // shape. `measured`/`unmeasuredReason` follow lib/measured-contract.ts's
    // convention so a consumer can render "not measured" instead of a false
    // failing score.
    // #1169: windowed missed-seal analysis from skynet.sealing_stats. Any
    // failure or empty table leaves the fields null (unmeasured).
    let sealing = new Map<string, MissedSealSummary>();
    try {
      const rows = await defaultConsensusInputs.sealingRows(10);
      if (rows.measured && rows.value.length > 0) {
        sealing = analyzeMissedSeals(rows.value).summaries;
        setMissedSealGauges([...sealing.values()]);
      }
    } catch {
      // sealing_stats unavailable — missed-seal fields stay null
    }

    const validators: Validator[] = validatorResult.rows.map((v, index) => {
      const perf = performanceData.find(p => p.address.toLowerCase() === v.address.toLowerCase());
      const xdcAddress = v.address.startsWith('0x')
        ? v.address.replace('0x', 'xdc')
        : v.address;
      const measured = perf != null;

      return {
        address: v.address.toLowerCase(),
        xdcAddress: xdcAddress.toLowerCase(),
        status: v.status,
        rank: index + 1,
        stake: v.stake_xdc ? parseFloat(v.stake_xdc).toFixed(2) : undefined,
        uptimePercent: perf?.uptime_percent ? parseFloat(perf.uptime_percent.toFixed(2)) : undefined,
        blocksProduced: perf?.blocks_produced || 0,
        blocksExpected: perf?.blocks_expected || 0,
        blockProductionRate: perf?.block_production_rate ? parseFloat(perf.block_production_rate.toFixed(2)) : 0,
        votesParticipated: perf?.votes_participated || 0,
        votesExpected: perf?.votes_expected || 0,
        voteParticipationPercent: perf?.vote_participation_percent ? parseFloat(perf.vote_participation_percent.toFixed(2)) : 0,
        qcContributions: perf?.qc_contributions || 0,
        qcContributionPercent: perf?.qc_contribution_percent ? parseFloat(perf.qc_contribution_percent.toFixed(2)) : 0,
        missedBlocks: perf?.missed_blocks || 0,
        gapBlocks: perf?.gap_blocks_created || 0,
        overallScore: measured ? (perf?.overall_score ?? null) : null,
        measured,
        missedSealStreak: sealing.get(v.address.toLowerCase())?.streak ?? null,
        soloMissEpochs: sealing.get(v.address.toLowerCase())?.soloMissEpochs ?? null,
        ...(measured ? {} : { unmeasuredReason: 'No skynet.validator_performance row for this validator/epoch (#883 — table has no writer).' }),
        lastSeen: v.collected_at
      };
    });

    // Calculate summary stats. Averages/perf-tier counts are computed only
    // over *measured* validators — averaging in a null-turned-0 for every
    // unmeasured validator would silently drag the average to 0 and mark
    // every validator a "low performer", which is exactly the false-red
    // mirror of the false-green #850 shape. `red`/`lowPerformers` must stay
    // reachable for validators that are genuinely measured and scoring
    // low — this only withholds a verdict when there is no measured data.
    const activeCount = validators.filter(v => v.status === 'active').length;
    const totalCount = validators.length;
    const measuredValidators = validators.filter(v => v.measured && v.overallScore !== null);
    const avgScore = measuredValidators.length > 0
      ? measuredValidators.reduce((sum, v) => sum + (v.overallScore as number), 0) / measuredValidators.length
      : null;

    return NextResponse.json({
      success: true,
      data: {
        epoch: targetEpoch,
        validators,
        summary: {
          total: totalCount,
          active: activeCount,
          standby: validators.filter(v => v.status === 'standby').length,
          penalized: validators.filter(v => v.status === 'penalized').length,
          measuredCount: measuredValidators.length,
          averageScore: avgScore === null ? null : parseFloat(avgScore.toFixed(2)),
          highPerformers: measuredValidators.filter(v => (v.overallScore as number) >= 80).length,
          lowPerformers: measuredValidators.filter(v => (v.overallScore as number) < 50).length,
          ...(measuredValidators.length === 0
            ? { unmeasuredReason: 'No validator in this epoch has a skynet.validator_performance row (#883 — table has no writer).' }
            : {}),
        }
      },
      timestamp: new Date().toISOString()
    }, {
      headers: {
        'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30'
      }
    });
  } catch (error: any) {
    console.error('Validators error:', error.message);
    return NextResponse.json({
      success: false,
      error: error.message
    }, { status: 500 });
  }
}
