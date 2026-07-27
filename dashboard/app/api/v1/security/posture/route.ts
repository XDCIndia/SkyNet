import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  computeSecurityPosture,
  deriveFleetSignals,
  type FleetClientRow,
  type PostureSignals,
} from '@/lib/security-posture';

export const dynamic = 'force-dynamic';

function isMissingRelation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '42P01';
}

/**
 * GET /api/v1/security/posture
 * Public network security posture score (0-100) with tier (Issue #706).
 *
 * Computes a fleet-wide security posture score from signals SkyNet already
 * collects — client CVE exposure (#705), client diversity, version currency,
 * config drift vs baseline (#730) and active alerts — and classifies it into
 * a tier: excellent (>=90), good (>=75), fair (>=60), poor (>=40), critical
 * (<40). An empty fleet yields score:null / tier:'unknown'.
 *
 * Each evaluation is snapshotted to skynet.network_security_posture
 * (migration 183); pass ?history=N (1-100) to include the N most recent
 * snapshots. Degrades gracefully: optional sources that are unavailable
 * (e.g. migration 181 not applied) drop out of the weighted average, and
 * when migration 183 is missing the response carries persisted:false.
 */
export async function GET(request: NextRequest) {
  try {
    // Public read — dashboard reads allowed, matching other v1 GETs.
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return unauthorizedResponse(auth.error);
      }
    }

    const { searchParams } = new URL(request.url);
    const historyParam = searchParams.get('history');
    const historyLimit = historyParam === null ? 0 : parseInt(historyParam, 10);
    if (historyParam !== null && (!Number.isFinite(historyLimit) || historyLimit < 1 || historyLimit > 100)) {
      return NextResponse.json(
        { success: false, error: 'Invalid history filter (expected 1-100)' },
        { status: 400 },
      );
    }

    // 1. Fleet client identities (core source — node_metrics + nodes).
    const fleetResult = await query<{ node_id: string; client_type: string | null; client_version: string | null }>(
      `WITH latest AS (
         SELECT DISTINCT ON (node_id)
           node_id,
           client_version
         FROM skynet.node_metrics
         WHERE collected_at > NOW() - INTERVAL '15 minutes'
         ORDER BY node_id, collected_at DESC
       )
       SELECT n.id AS node_id,
              n.client_type,
              COALESCE(l.client_version, n.client_version) AS client_version
       FROM skynet.nodes n
       LEFT JOIN latest l ON n.id = l.node_id
       WHERE n.is_active = true`
    );
    const fleetSignals = deriveFleetSignals(
      fleetResult.rows.map<FleetClientRow>((row) => ({
        nodeId: row.node_id,
        clientType: row.client_type,
        clientVersion: row.client_version,
      })),
    );

    // 2. Config drift (optional — migration 181). Unavailable => signal null,
    //    the weight is redistributed across the remaining components.
    let configDrift: PostureSignals['configDrift'] = null;
    try {
      const drifted = await query<{ drifted: number }>(
        `SELECT COUNT(*)::int AS drifted FROM skynet.node_config_drift WHERE ok = false`
      );
      configDrift = { nodesDrifted: Number(drifted.rows[0]?.drifted ?? 0) };
    } catch (error) {
      if (!isMissingRelation(error)) throw error;
    }

    // 3. Active alerts by severity (core source — skynet.alerts).
    let activeAlerts: PostureSignals['activeAlerts'] = null;
    try {
      const alertResult = await query<{ severity: string; c: number }>(
        `SELECT severity, COUNT(*)::int AS c FROM skynet.alerts WHERE status = 'active' GROUP BY severity`
      );
      activeAlerts = {
        critical: Number(alertResult.rows.find((r) => r.severity === 'critical')?.c ?? 0),
        warning: Number(alertResult.rows.find((r) => r.severity === 'warning')?.c ?? 0),
      };
    } catch (error) {
      if (!isMissingRelation(error)) throw error;
    }

    const signals: PostureSignals = { ...fleetSignals, configDrift, activeAlerts };
    const posture = computeSecurityPosture(signals);
    const computedAt = new Date().toISOString();

    // 4. Snapshot the evaluation (optional — migration 183).
    let persisted = true;
    try {
      await query(
        `INSERT INTO skynet.network_security_posture (score, tier, total_nodes, components, signals, computed_at)
         VALUES ($1, $2, $3, $4, $5, NOW())`,
        [posture.score, posture.tier, posture.totalNodes, JSON.stringify(posture.components), JSON.stringify(signals)]
      );
    } catch (error) {
      if (!isMissingRelation(error)) throw error;
      persisted = false;
    }

    // 5. Optional score history, newest first.
    let history: Array<{ id: number; score: number | null; tier: string; totalNodes: number; computedAt: string }> | undefined;
    if (historyLimit > 0) {
      history = [];
      try {
        const historyResult = await query<{ id: string; score: number | null; tier: string; total_nodes: number; computed_at: string }>(
          `SELECT id, score, tier, total_nodes, computed_at
           FROM skynet.network_security_posture
           ORDER BY computed_at DESC
           LIMIT $1`,
          [historyLimit]
        );
        history = historyResult.rows.map((row) => ({
          id: Number(row.id),
          score: row.score === null ? null : Number(row.score),
          tier: row.tier,
          totalNodes: Number(row.total_nodes),
          computedAt: row.computed_at,
        }));
      } catch (error) {
        if (!isMissingRelation(error)) throw error;
      }
    }

    return NextResponse.json(
      {
        success: true,
        data: {
          score: posture.score,
          tier: posture.tier,
          totalNodes: posture.totalNodes,
          components: posture.components,
          computedAt,
          persisted,
          ...(history !== undefined ? { history } : {}),
        },
        timestamp: computedAt,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error: any) {
    console.error('Error computing network security posture:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to compute network security posture' },
      { status: 500 },
    );
  }
}
