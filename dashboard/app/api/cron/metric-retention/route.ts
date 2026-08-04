/**
 * Cron endpoint: metric retention lifecycle — Issue #681
 *
 * Runs one runMetricRetentionLifecycle() pass:
 *   1. rollup policy — aggregate raw skynet.node_metrics samples older than
 *      METRICS_ROLLUP_AFTER_HOURS (default 24h) into 1-hour rollups
 *      (skynet.rollup_node_metrics_1h, migration 198);
 *   2. cold-tier export — move rollups older than
 *      METRICS_ROLLUP_HOT_RETENTION_DAYS (default 90d) to the configured
 *      S3-compatible bucket as one NDJSON object per UTC day, recorded in the
 *      skynet.cold_tier_exports manifest, then removed from the warm tier
 *      (unless METRICS_COLD_DELETE_AFTER_EXPORT=false). Logs (and reports in
 *      the response) exactly which METRICS_COLD_TIER_* var is missing when
 *      unconfigured, rather than a silent no-op (#886).
 *   3. warm prune — bounds node_metrics_hourly growth regardless of whether
 *      the cold tier is configured (#886). When configured this is only a
 *      safety net for days the export pass already recorded but failed to
 *      delete inline; when unconfigured, rollups past
 *      METRICS_ROLLUP_HOT_RETENTION_DAYS are pruned explicitly (and logged),
 *      since they will never be archived otherwise — this is what makes
 *      warm-tier growth bounded without requiring S3.
 *   4. stall check — raises/resolves a deduped skynet.alerts row
 *      (fingerprint `metric-retention-stall`) when node_metrics_hourly's
 *      newest bucket has fallen behind NOW() past the allowed rollup lag,
 *      and/or raw rows survive past the prune+grace boundary (#886).
 *
 * The same pass runs in-process as the MetricRetentionLifecycle background job
 * every METRICS_RETENTION_SWEEP_INTERVAL_MS (default 1 h); this endpoint exists
 * for external schedulers and manual runs, e.g.:
 *
 *   curl -X POST https://<skynet-host>/api/cron/metric-retention \
 *     -H "Authorization: Bearer $CRON_SECRET"
 */

import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { query } from '@/lib/db';
import { runMetricRetentionLifecycle, retentionConfigFromEnv } from '@/lib/metric-retention';

function isAuthorized(request: NextRequest): boolean {
  // Fail closed when unset (#536 pattern): `Bearer ${undefined}` must never
  // authenticate.
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) return false;
  const authBuf = Buffer.from(request.headers.get('authorization') ?? '');
  const expectedBuf = Buffer.from(`Bearer ${cronSecret}`);
  return authBuf.length === expectedBuf.length && crypto.timingSafeEqual(authBuf, expectedBuf);
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  if (!process.env.CRON_SECRET) {
    console.error('[Cron MetricRetention] CRON_SECRET not configured — refusing to run');
    return NextResponse.json({ error: 'Cron not configured' }, { status: 503 });
  }
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const result = await runMetricRetentionLifecycle(query, retentionConfigFromEnv());
    return NextResponse.json({
      success:
        !('skipped' in result.rollup) &&
        !result.coldExport.error &&
        !('skipped' in result.warmPrune),
      ranAt: result.ranAt,
      rollup: result.rollup,
      coldExport: {
        enabled: result.coldExport.enabled,
        exportedDays: result.coldExport.exported.length,
        exportedRows: result.coldExport.exported.reduce((acc, d) => acc + d.rows, 0),
        exportedBytes: result.coldExport.exported.reduce((acc, d) => acc + d.bytes, 0),
        pendingDays: result.coldExport.pendingDays,
        days: result.coldExport.exported,
        ...(result.coldExport.error && { error: result.coldExport.error }),
        // #886: this used to be silently 0 rows forever with no field explaining why.
        ...(result.coldExport.reason && { reason: result.coldExport.reason }),
      },
      // #886: bounds node_metrics_hourly growth whether or not the cold tier
      // is configured — see lib/metric-retention.ts's runWarmPrunePass.
      warmPrune: result.warmPrune,
      // #886: acceptance-criteria stall alert — see lib/metric-retention.ts's
      // checkMetricRetentionStall. `stalled` reflects the data (rollup lag /
      // raw backlog), not "did this sweep run".
      stall: result.stall,
    });
  } catch (error: any) {
    console.error('[Cron MetricRetention Error]', error);
    return NextResponse.json(
      { error: 'Internal server error', details: error.message },
      { status: 500 }
    );
  }
}
