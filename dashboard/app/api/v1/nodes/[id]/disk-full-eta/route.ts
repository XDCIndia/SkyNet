import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest, notFoundResponse } from '@/lib/auth';
import { assessDiskFullEta, type DiskMetricSample } from '@/lib/disk-full-eta';
import {
  retentionConfigFromEnv,
  splitRangeByTier,
  queryRollupHistory,
} from '@/lib/metric-retention';

// UUID regex validator per RFC 4122
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DEFAULT_WINDOW_HOURS = 6;
const MAX_WINDOW_HOURS = 168; // 7 days — beyond this the raw retention (~40h,
// see lib/metric-retention.ts) and the ~25h-lagged hourly rollup can't add
// meaningful resolution anyway, and it keeps the rollup query bounded.

/**
 * GET /api/v1/nodes/[id]/disk-full-eta
 * Issue #426 (re-scoped per ADR-004) — disk-full ETA forecaster.
 *
 * Runs the heuristic forecaster (lib/disk-full-eta.ts) over the node's
 * recent disk_percent history and returns a level (none/watch/predicted),
 * an ETA to the full threshold, and the reason codes behind the verdict.
 *
 * ADR-004: this is a linear projection, not a trained model — see the ADR
 * for why (raw retention here is ~40h, not the 90 days #426 originally
 * assumed).
 *
 * The requested window can reach past the raw retention window, so this
 * transparently spans the raw + 1h-rollup tiers the same way
 * GET /api/v1/nodes/[id]/metrics/history does (lib/metric-retention.ts),
 * rather than silently losing history to the rollup lag (#804).
 *
 * Auth: Bearer API key (anonymous dashboard read allowed, like /stall-risk —
 * the response carries only percentages and verdicts, no operator-only
 * fields).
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
    const windowParam = Number.parseInt(searchParams.get('windowHours') ?? '', 10);
    const windowHours = Number.isFinite(windowParam)
      ? Math.min(MAX_WINDOW_HOURS, Math.max(1, windowParam))
      : DEFAULT_WINDOW_HOURS;

    const nodeResult = await query(
      `SELECT id, name FROM skynet.nodes WHERE id = $1 AND is_active = true`,
      [id]
    );

    if (nodeResult.rows.length === 0) {
      return notFoundResponse('Node');
    }

    const nowMs = Date.now();
    const fromMs = nowMs - windowHours * 3_600_000;

    // Span the raw + rollup retention tiers (#681/#804) so a window that
    // reaches past the raw retention window (~40h today) doesn't silently
    // drop the oldest part of the range.
    const retentionCfg = retentionConfigFromEnv();
    const segments = splitRangeByTier(fromMs, nowMs, retentionCfg, nowMs);
    const rawSegment = segments.find((s) => s.tier === 'raw');
    const rollupSegment = segments.find((s) => s.tier === 'rollup');

    // Raw tier: bounded by the requested window (clamped above) and always
    // filtered to this single node_id, which idx_metrics_node_time
    // (node_id, collected_at DESC) covers directly.
    const metricsResult = await query(
      `SELECT disk_percent, collected_at
         FROM skynet.node_metrics
        WHERE node_id = $1
          AND collected_at >= $2
        ORDER BY collected_at ASC`,
      [id, new Date(rawSegment ? rawSegment.fromMs : fromMs)]
    );

    const rawSamples: DiskMetricSample[] = metricsResult.rows.map((row: any) => ({
      collectedAt: new Date(row.collected_at).getTime(),
      diskPercent: row.disk_percent === null ? null : Number(row.disk_percent),
    }));

    // Rollup tier (skynet.node_metrics_hourly, migration 198): only queried
    // when the window reaches into it. Missing table (migration not applied)
    // degrades to raw-only, same pattern as the metrics/history route.
    let rollupSamples: DiskMetricSample[] = [];
    if (rollupSegment) {
      try {
        const rollupPoints = await queryRollupHistory(query, id, rollupSegment.fromMs, rollupSegment.toMs);
        rollupSamples = rollupPoints.map((p) => ({
          collectedAt: new Date(p.timestamp).getTime(),
          diskPercent: p.disk_percent,
        }));
      } catch (rollupError: any) {
        console.warn('Disk-full ETA: warm tier unavailable, continuing raw-only:', rollupError?.message);
      }
    }

    const samples = [...rollupSamples, ...rawSamples];
    const assessment = assessDiskFullEta(samples, { now: nowMs, windowMs: windowHours * 3_600_000 });

    return NextResponse.json({
      success: true,
      data: {
        nodeId: id,
        level: assessment.level,
        etaHours: assessment.etaHours,
        etaMinutes: assessment.etaMinutes,
        confidence: assessment.confidence,
        reasonCodes: assessment.reasonCodes,
        reasons: assessment.reasons,
        currentPercent: assessment.currentPercent,
        slopePctPerHour: assessment.slopePctPerHour,
        r2: assessment.r2,
        sampleCount: assessment.sampleCount,
        windowHours,
      },
    });
  } catch (error: any) {
    console.error('Error computing disk-full ETA:', error);

    return NextResponse.json(
      { error: 'Failed to compute disk-full ETA', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
