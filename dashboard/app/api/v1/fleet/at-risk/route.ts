import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest } from '@/lib/auth';

/**
 * GET /api/v1/fleet/at-risk
 * Issue #471 — fleet-wide "At-Risk Masternodes" panel, sorted by penalty ETA.
 */
export async function GET(request: NextRequest) {
  try {
    let auth: { valid: boolean; nodeId?: string; permissions?: string[]; error?: string } = { valid: true };
    if (!isDashboardReadRequest(request)) {
      auth = await authenticateRequest(request);
      if (!auth.valid) {
        return unauthorizedResponse(auth.error);
      }
    }

    const result = await query(
      `SELECT r.node_id, n.name AS node_name, n.coinbase,
              r.risk_level, r.miss_rate, r.eta_epochs, r.reason, r.updated_at
       FROM skynet.node_penalty_risk r
       JOIN skynet.nodes n ON n.id = r.node_id AND n.is_active = true
       WHERE r.risk_level IN ('watch', 'warning', 'critical')
       ORDER BY
         CASE r.risk_level
           WHEN 'critical' THEN 0
           WHEN 'warning'  THEN 1
           ELSE 2
         END,
         r.eta_epochs ASC NULLS LAST,
         r.miss_rate DESC NULLS LAST
       LIMIT 100`
    );

    return NextResponse.json({
      atRisk: result.rows.map((row: any) => ({
        nodeId: row.node_id,
        nodeName: row.node_name,
        coinbase: row.coinbase,
        penaltyRisk: row.risk_level,
        missRate: row.miss_rate !== null ? parseFloat(row.miss_rate) : null,
        epochsUntilPenalty: row.eta_epochs !== null ? parseFloat(row.eta_epochs) : null,
        reason: row.reason,
        assessedAt: row.updated_at,
      })),
      count: result.rows.length,
    });
  } catch (error: any) {
    console.error('Error fetching at-risk fleet:', error);
    return NextResponse.json(
      { error: 'Failed to fetch at-risk fleet', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
