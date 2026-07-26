import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest, notFoundResponse } from '@/lib/auth';
import { assessStallRisk, median, type MetricSample } from '@/lib/stall-predictor';

// UUID regex validator per RFC 4122
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DEFAULT_LOOKBACK_MINUTES = 180;
const MAX_LOOKBACK_MINUTES = 720;

/**
 * GET /api/v1/nodes/[id]/stall-risk
 * Issue #478 — predictive stall detection.
 *
 * Runs the heuristic forecaster (lib/stall-predictor.ts) over the node's
 * recent node_metrics history and returns the stall risk level, ETA,
 * reason codes, and the node's historical prediction accuracy.
 *
 * Auth: Bearer API key (anonymous dashboard read allowed, like /status —
 * the response carries only rates and verdicts, no operator-only fields).
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const isAnon = isDashboardReadRequest(request);
    let auth: { valid: boolean; nodeId?: string; permissions?: string[]; error?: string } = { valid: true };
    if (!isAnon) {
      auth = await authenticateRequest(request);
      if (!auth.valid) {
        return unauthorizedResponse(auth.error);
      }
    }

    const { id } = await params;

    if (!id || id === 'undefined' || !UUID_REGEX.test(id)) {
      return NextResponse.json(
        { error: 'invalid node id' },
        { status: 400 }
      );
    }

    // Verify node ownership (if using node-specific key)
    if (auth.nodeId && auth.nodeId !== id) {
      return NextResponse.json(
        { error: 'API key does not have access to this node', code: 'FORBIDDEN' },
        { status: 403 }
      );
    }

    const { searchParams } = new URL(request.url);
    const lookbackParam = Number.parseInt(searchParams.get('windowMinutes') ?? '', 10);
    const lookbackMinutes = Number.isFinite(lookbackParam)
      ? Math.min(MAX_LOOKBACK_MINUTES, Math.max(15, lookbackParam))
      : DEFAULT_LOOKBACK_MINUTES;

    const nodeResult = await query(
      `SELECT id, name FROM skynet.nodes WHERE id = $1 AND is_active = true`,
      [id]
    );

    if (nodeResult.rows.length === 0) {
      return notFoundResponse('Node');
    }

    // Metric history for this node (block height + peer count per sample)
    const metricsResult = await query(
      `SELECT block_height, peer_count, collected_at
         FROM skynet.node_metrics
        WHERE node_id = $1
          AND collected_at > NOW() - ($2 || ' minutes')::interval
        ORDER BY collected_at ASC`,
      [id, lookbackMinutes]
    );

    const samples: MetricSample[] = metricsResult.rows.map((row: any) => ({
      collectedAt: new Date(row.collected_at).getTime(),
      blockHeight: row.block_height === null ? null : Number(row.block_height),
      peerCount: row.peer_count === null ? null : Number(row.peer_count),
    }));

    // Fleet context: recent advance rate of every other online node, so the
    // forecaster can tell "this node is decaying" from "the network is quiet".
    const fleetResult = await query(
      `SELECT node_id,
              (MAX(block_height) - MIN(block_height))
                / GREATEST(EXTRACT(EPOCH FROM (MAX(collected_at) - MIN(collected_at))) / 60, 1) AS rate
         FROM skynet.node_metrics
        WHERE collected_at > NOW() - INTERVAL '15 minutes'
          AND node_id <> $1
          AND block_height IS NOT NULL
        GROUP BY node_id
       HAVING COUNT(*) >= 2`,
      [id]
    );
    const fleetMedianRate = median(
      fleetResult.rows.map((row: any) => Number(row.rate)).filter((r: number) => Number.isFinite(r))
    );

    const assessment = assessStallRisk(samples, {
      fleetMedianRatePerMin: fleetMedianRate,
    });

    // Open predictions for this node (feedback-loop table — migration 104).
    // Degrade gracefully when the migration has not been applied yet.
    let openPredictions: unknown[] = [];
    let accuracy: { total: number; stalls: number; hitRate: number | null } | null = null;
    try {
      const openResult = await query(
        `SELECT episode_id, level, eta_minutes, confidence, reason_codes, predicted_at
           FROM skynet.stall_predictions
          WHERE node_id = $1
            AND outcome_recorded_at IS NULL
          ORDER BY predicted_at DESC
          LIMIT 5`,
        [id]
      );
      openPredictions = openResult.rows;

      const accuracyResult = await query(
        `SELECT COUNT(*) AS total,
                COUNT(*) FILTER (WHERE stall_occurred) AS stalls
           FROM skynet.stall_predictions
          WHERE node_id = $1
            AND outcome_recorded_at IS NOT NULL
            AND level = 'predicted'`,
        [id]
      );
      const total = Number(accuracyResult.rows[0]?.total ?? 0);
      const stalls = Number(accuracyResult.rows[0]?.stalls ?? 0);
      accuracy = {
        total,
        stalls,
        hitRate: total > 0 ? Math.round((stalls / total) * 100) / 100 : null,
      };
    } catch (err: any) {
      if (!err?.message?.includes('does not exist')) throw err;
    }

    return NextResponse.json({
      success: true,
      data: {
        nodeId: id,
        level: assessment.level,
        etaMinutes: assessment.etaMinutes,
        confidence: assessment.confidence,
        reasonCodes: assessment.reasonCodes,
        reasons: assessment.reasons,
        currentRatePerMin: assessment.currentRatePerMin,
        baselineRatePerMin: assessment.baselineRatePerMin,
        rateDecayPerHour: assessment.rateDecayPerHour,
        peersAdvancing: assessment.peersAdvancing,
        fleetMedianRatePerMin: fleetMedianRate,
        sampleCount: assessment.sampleCount,
        windowMinutes: lookbackMinutes,
        openPredictions,
        accuracy,
      },
    });
  } catch (error: any) {
    console.error('Error computing stall risk:', error);

    return NextResponse.json(
      { error: 'Failed to compute stall risk', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
