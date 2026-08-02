import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { z } from 'zod';

// Query params schema
const AlertHistoryQuerySchema = z.object({
  status: z.enum(['firing', 'acknowledged', 'resolved']).optional(),
  severity: z.enum(['critical', 'warning', 'info']).optional(),
  nodeId: z.string().uuid().optional(),
  limit: z.coerce.number().min(1).max(100).default(50),
  offset: z.coerce.number().min(0).default(0),
});

// #1002 — maps the API's public "firing" status (used by the alert history
// timeline UI, app/alerts/page.tsx's AlertHistory type and StatusBadge) to
// the value actually stored in skynet.alerts.status ('active' — see the
// CHECK constraint added in migration 223). No row in this table has ever
// had status='firing'; it is purely this endpoint's external vocabulary.
const API_STATUS_TO_DB_STATUS: Record<string, string> = {
  firing: 'active',
};
const DB_STATUS_TO_API_STATUS: Record<string, string> = {
  active: 'firing',
};

/**
 * GET /api/v1/alerts/history
 * Get alert history with filters
 *
 * #1002 — this used to select `ah.channel_id` (plus severity, title, status,
 * fired_at, acknowledged_at, resolved_at, acknowledged_by, metadata) from
 * skynet.alert_history. None of those columns exist there: alert_history
 * (migration 002) is a narrow notification-delivery log with exactly
 * (id, rule_id, node_id, incident_id, channels_notified text[], message,
 * sent_at) — see lib/alert-delivery.ts's logAlertHistory(), its only writer.
 * It has never recorded severity/title/status/timestamps because it was
 * never meant to; the FROM clause simply named the wrong table.
 *
 * The table that actually carries this shape is skynet.alerts (migration
 * 006 + 223's CHECK constraints) — the same table GET /api/v1/alerts/active
 * already reads, just without an "all statuses, chronological" view. This
 * route now reads skynet.alerts instead, which happens to make "history"
 * and "active" siblings of the same underlying data, as the UI's own fields
 * (severity/title/status/firedAt/nodeName) already assumed.
 *
 * channelId/channelName/channelType are dropped from the SELECT rather than
 * patched in: the AlertHistory interface in app/alerts/page.tsx declares
 * them, but the rendered timeline/list views (AlertTimeline, the history
 * tab) never read them — checked both call sites before removing. No table
 * in this schema (skynet.alert_deliveries does not exist; skynet.alerts and
 * skynet.notifications carry no channel_id) has per-alert channel
 * attribution to source them from; channel delivery outcomes live in
 * skynet.webhook_deliveries (webhook channels only) and the
 * channels_notified text[] on skynet.alert_history, neither of which maps
 * 1:1 to a single alert row the way the old query assumed.
 */
async function getHandler(request: NextRequest) {
  const { searchParams } = new URL(request.url);

  // #210 — coerce null → undefined so .default() applies; same pattern as #202.
  // limit/offset were missing the coercion — z.coerce.number()(null) becomes 0,
  // which then fails .min(1) for limit.
  const params = AlertHistoryQuerySchema.parse({
    status: searchParams.get('status') ?? undefined,
    severity: searchParams.get('severity') ?? undefined,
    nodeId: searchParams.get('nodeId') ?? undefined,
    limit: searchParams.get('limit') ?? undefined,
    offset: searchParams.get('offset') ?? undefined,
  });

  const conditions: string[] = [];
  const values: unknown[] = [];
  let paramIndex = 1;

  if (params.status) {
    conditions.push(`a.status = $${paramIndex++}`);
    values.push(API_STATUS_TO_DB_STATUS[params.status] ?? params.status);
  }

  if (params.severity) {
    conditions.push(`a.severity = $${paramIndex++}`);
    values.push(params.severity);
  }

  if (params.nodeId) {
    conditions.push(`a.node_id = $${paramIndex++}`);
    values.push(params.nodeId);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  const [alerts, countResult] = await Promise.all([
    queryAll(`
      SELECT
        a.id,
        a.rule_id as "ruleId",
        a.node_id as "nodeId",
        -- a.node_name is a denormalised snapshot, NULL on 12,646 of the 20,894
        -- alerts that carry a node_id — and 12,030 of those still resolve against
        -- skynet.nodes. Reading the column alone left ~58% of history rows with no
        -- node name (and the Diagnose button labelled just "Node") when the name is
        -- one join away. The old pre-#1002 query joined nodes for exactly this.
        COALESCE(a.node_name, n.name) as "nodeName",
        a.severity,
        a.title,
        a.message,
        a.status,
        a.triggered_at as "firedAt",
        a.acknowledged_at as "acknowledgedAt",
        a.resolved_at as "resolvedAt",
        a.acknowledged_by as "acknowledgedBy"
      FROM skynet.alerts a
      LEFT JOIN skynet.nodes n ON n.id = a.node_id
      ${whereClause}
      ORDER BY a.triggered_at DESC
      LIMIT $${paramIndex} OFFSET $${paramIndex + 1}
    `, [...values, params.limit, params.offset]),
    queryAll(`
      SELECT COUNT(*) as total
      FROM skynet.alerts a
      ${whereClause}
    `, values),
  ]);

  // Translate the DB's 'active' back to the API's public 'firing' vocabulary.
  for (const row of alerts as Array<Record<string, unknown>>) {
    if (typeof row.status === 'string' && row.status in DB_STATUS_TO_API_STATUS) {
      row.status = DB_STATUS_TO_API_STATUS[row.status];
    }
  }

  const total = parseInt(countResult[0]?.total || '0');

  return NextResponse.json({
    success: true,
    data: alerts,
    meta: {
      total,
      limit: params.limit,
      offset: params.offset,
      hasMore: params.offset + alerts.length < total,
    },
  });
}

export const GET = withErrorHandling(getHandler);
