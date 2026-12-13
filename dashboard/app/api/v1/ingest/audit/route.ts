import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { auditThresholdsFromEnv, INGEST_AUDIT_RULE_TYPE } from '@/lib/ingest-audit';

export const dynamic = 'force-dynamic';

function isMissingRelation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '42P01';
}

interface FindingRow {
  id: string;
  kind: string;
  severity: string;
  node_id: string | null;
  node_name: string | null;
  title: string;
  detail: string | null;
  meta: unknown;
  detected_at: string;
}

/**
 * GET /api/v1/ingest/audit
 * Metric-ingest data-quality audit findings (Issue #685).
 *
 * Reads the findings recorded by runIngestAudit() (background job
 * IngestAuditJob / POST /api/cron/ingest-audit) into
 * skynet.ingest_audit_findings (migration 190): silent nodes, metric gaps,
 * out-of-order arrival and cardinality growth. Also reports the active
 * thresholds and how many 'ingest_audit' alerts are currently firing.
 *
 * Query params:
 *   hours — lookback window for findings, 1..168 (default 24)
 *   limit — 1..200 (default 50)
 *
 * Degrades gracefully: when migration 190 is not applied the response carries
 * available:false instead of a 500.
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { searchParams } = new URL(request.url);
    const hours = parseInt(searchParams.get('hours') ?? '24', 10);
    if (!Number.isFinite(hours) || hours < 1 || hours > 168) {
      return NextResponse.json(
        { success: false, error: 'Invalid hours (expected 1-168)' },
        { status: 400 }
      );
    }
    const limit = parseInt(searchParams.get('limit') ?? '50', 10);
    if (!Number.isFinite(limit) || limit < 1 || limit > 200) {
      return NextResponse.json(
        { success: false, error: 'Invalid limit (expected 1-200)' },
        { status: 400 }
      );
    }

    let findings: Array<Record<string, unknown>>;
    try {
      const result = await query<FindingRow>(
        `SELECT id, kind, severity, node_id, node_name, title, detail, meta, detected_at
           FROM skynet.ingest_audit_findings
          WHERE detected_at > NOW() - ($1 || ' hours')::interval
          ORDER BY detected_at DESC
          LIMIT $2`,
        [String(hours), limit]
      );
      findings = result.rows.map((row) => ({
        id: Number(row.id),
        kind: row.kind,
        severity: row.severity,
        nodeId: row.node_id,
        nodeName: row.node_name,
        title: row.title,
        detail: row.detail,
        meta: row.meta ?? {},
        detectedAt: row.detected_at,
      }));
    } catch (error) {
      if (!isMissingRelation(error)) throw error;
      return NextResponse.json(
        {
          success: true,
          data: {
            available: false,
            count: 0,
            findings: [],
            activeAlerts: 0,
            thresholds: auditThresholdsFromEnv(),
          },
          timestamp: new Date().toISOString(),
        },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }

    let activeAlerts = 0;
    try {
      const alertResult = await query<{ c: number }>(
        `SELECT COUNT(*)::int AS c FROM skynet.alerts
          WHERE rule_type = $1 AND status = 'active'`,
        [INGEST_AUDIT_RULE_TYPE]
      );
      activeAlerts = Number(alertResult.rows[0]?.c ?? 0);
    } catch (error) {
      if (!isMissingRelation(error)) throw error;
    }

    return NextResponse.json(
      {
        success: true,
        data: {
          available: true,
          count: findings.length,
          findings,
          activeAlerts,
          thresholds: auditThresholdsFromEnv(),
        },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error: any) {
    console.error('Error fetching ingest audit findings:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch ingest audit findings' },
      { status: 500 }
    );
  }
}
