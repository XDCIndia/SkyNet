import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest } from '@/lib/auth';

/**
 * GET /api/v1/fleet/stall-forecasts
 * Issue #478 — fleet-wide open stall predictions, sorted by ETA.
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
      `SELECT p.node_id, n.name AS node_name, p.level, p.stall_eta_minutes,
              p.confidence, p.reasons, p.predicted_at
       FROM skynet.stall_predictions p
       JOIN skynet.nodes n ON n.id = p.node_id AND n.is_active = true
       WHERE p.outcome IS NULL
       ORDER BY
         CASE p.level WHEN 'predicted' THEN 0 ELSE 1 END,
         p.stall_eta_minutes ASC NULLS LAST
       LIMIT 100`
    );

    return NextResponse.json({
      forecasts: result.rows.map((row: any) => ({
        nodeId: row.node_id,
        nodeName: row.node_name,
        level: row.level,
        stallEtaMinutes: row.stall_eta_minutes,
        confidence: row.confidence,
        reasons: row.reasons,
        predictedAt: row.predicted_at,
      })),
      count: result.rows.length,
    });
  } catch (error: any) {
    console.error('Error fetching stall forecasts:', error);
    return NextResponse.json(
      { error: 'Failed to fetch stall forecasts', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
