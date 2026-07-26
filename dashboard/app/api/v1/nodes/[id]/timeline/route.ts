import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, isDashboardReadRequest, notFoundResponse } from '@/lib/auth';
import {
  buildTimeline,
  ALL_KINDS,
  DEFAULT_LIMIT,
  type TimelineEventKind,
  type MetricSample,
  type IncidentRow,
  type AlertRow,
  type RestartRow,
} from '@/lib/node-timeline';

// UUID regex validator per RFC 4122
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MAX_LIMIT = 500;
const MAX_RANGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const DEFAULT_RANGE_MS = 24 * 60 * 60 * 1000; // 24 hours
// Raw row caps per source — merged/downsampled in lib/node-timeline.
const METRICS_ROW_CAP = 1000;
const EVENT_ROW_CAP = 200;

/**
 * GET /api/v1/nodes/[id]/timeline?from&to&limit&kinds
 *
 * Unified per-node health timeline (#493): merges heartbeats (node_metrics),
 * derived block-height stalls, incidents, alerts and restarts into one
 * reverse-chronological feed. No new tables — a read-time merge only.
 *
 * Auth: anonymous dashboard reads allowed; any Authorization header must be a
 * valid key, and node-scoped keys may only read their own node.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const isAnon = isDashboardReadRequest(request);
    let auth: { valid: boolean; nodeId?: string; error?: string } = { valid: true };
    if (!isAnon) {
      auth = await authenticateRequest(request);
      if (!auth.valid) {
        return unauthorizedResponse(auth.error);
      }
    }

    const { id } = await params;

    if (!id || id === 'undefined' || !UUID_REGEX.test(id)) {
      return NextResponse.json({ error: 'invalid node id' }, { status: 400 });
    }

    if (auth.nodeId && auth.nodeId !== id) {
      return NextResponse.json(
        { error: 'API key does not have access to this node', code: 'FORBIDDEN' },
        { status: 403 }
      );
    }

    // ---- query params ------------------------------------------------------
    const search = request.nextUrl.searchParams;

    const toParam = search.get('to');
    const fromParam = search.get('from');
    const toMs = toParam ? Date.parse(toParam) : Date.now();
    const fromMs = fromParam ? Date.parse(fromParam) : toMs - DEFAULT_RANGE_MS;
    if (!Number.isFinite(toMs) || !Number.isFinite(fromMs)) {
      return NextResponse.json({ error: 'invalid from/to timestamp' }, { status: 400 });
    }
    if (fromMs >= toMs) {
      return NextResponse.json({ error: 'from must be before to' }, { status: 400 });
    }
    if (toMs - fromMs > MAX_RANGE_MS) {
      return NextResponse.json({ error: 'time range exceeds 30 days' }, { status: 400 });
    }
    const fromIso = new Date(fromMs).toISOString();
    const toIso = new Date(toMs).toISOString();

    const limitParam = parseInt(search.get('limit') || '', 10);
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, MAX_LIMIT) : DEFAULT_LIMIT;

    let kinds: TimelineEventKind[] = ALL_KINDS;
    const kindsParam = search.get('kinds');
    if (kindsParam) {
      const requested = kindsParam.split(',').map((k) => k.trim().toLowerCase());
      kinds = ALL_KINDS.filter((k) => requested.includes(k));
      if (kinds.length === 0) {
        return NextResponse.json(
          { error: `invalid kinds — allowed: ${ALL_KINDS.join(', ')}` },
          { status: 400 }
        );
      }
    }

    // ---- node existence ----------------------------------------------------
    const nodeResult = await query(
      'SELECT id FROM skynet.nodes WHERE id = $1',
      [id]
    );
    if (nodeResult.rows.length === 0) {
      return notFoundResponse('Node');
    }

    // ---- source queries (only what the requested kinds need) ---------------
    const wantMetrics = kinds.includes('heartbeat') || kinds.includes('stall');
    const [metricsResult, incidentsResult, alertsResult, restartsResult] = await Promise.all([
      wantMetrics
        ? query(
            `SELECT collected_at, block_height, peer_count, cpu_percent, memory_percent, disk_percent
             FROM skynet.node_metrics
             WHERE node_id = $1 AND collected_at >= $2 AND collected_at <= $3
             ORDER BY collected_at DESC
             LIMIT $4`,
            [id, fromIso, toIso, METRICS_ROW_CAP]
          )
        : Promise.resolve({ rows: [] }),
      kinds.includes('incident')
        ? query(
            `SELECT id, type, severity, title, status, detected_at, resolved_at
             FROM skynet.incidents
             WHERE node_id = $1 AND detected_at >= $2 AND detected_at <= $3
             ORDER BY detected_at DESC
             LIMIT $4`,
            [id, fromIso, toIso, EVENT_ROW_CAP]
          )
        : Promise.resolve({ rows: [] }),
      kinds.includes('alert')
        ? query(
            `SELECT id, severity, title, status, rule_type, triggered_at, resolved_at
             FROM skynet.alerts
             WHERE node_id = $1 AND triggered_at >= $2 AND triggered_at <= $3
             ORDER BY triggered_at DESC
             LIMIT $4`,
            [id, fromIso, toIso, EVENT_ROW_CAP]
          )
        : Promise.resolve({ rows: [] }),
      kinds.includes('restart')
        ? query(
            `SELECT id, restarted_at, reason, restart_type, result
             FROM skynet.restart_history
             WHERE node_id = $1 AND restarted_at >= $2 AND restarted_at <= $3
             ORDER BY restarted_at DESC
             LIMIT $4`,
            [id, fromIso, toIso, EVENT_ROW_CAP]
          )
        : Promise.resolve({ rows: [] }),
    ]);

    const events = buildTimeline(
      {
        metrics: metricsResult.rows as MetricSample[],
        incidents: incidentsResult.rows as IncidentRow[],
        alerts: alertsResult.rows as AlertRow[],
        restarts: restartsResult.rows as RestartRow[],
      },
      { limit, kinds }
    );

    const counts: Record<TimelineEventKind, number> = {
      heartbeat: 0, stall: 0, incident: 0, alert: 0, restart: 0,
    };
    for (const e of events) counts[e.kind] += 1;

    return NextResponse.json({
      success: true,
      nodeId: id,
      from: fromIso,
      to: toIso,
      events,
      counts,
      truncated:
        metricsResult.rows.length >= METRICS_ROW_CAP ||
        incidentsResult.rows.length >= EVENT_ROW_CAP ||
        alertsResult.rows.length >= EVENT_ROW_CAP ||
        restartsResult.rows.length >= EVENT_ROW_CAP,
    });
  } catch (error) {
    console.error('Error fetching node timeline:', error);
    return NextResponse.json(
      { error: 'Failed to fetch node timeline', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
