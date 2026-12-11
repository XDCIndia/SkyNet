import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  summarizeStageLatencies,
  type IngestTrace,
} from '@/lib/ingest-tracing';

export const dynamic = 'force-dynamic';

function isMissingRelation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '42P01';
}

interface TraceRow {
  id: string;
  trace_id: string;
  event: string;
  node_name: string | null;
  chain_id: number | null;
  started_at: string;
  duration_ms: number;
  ok: boolean;
  error: string | null;
  spans: unknown;
}

/**
 * GET /api/v1/ingest/traces
 * Ingestion-pipeline latency traces (Issue #685).
 *
 * Reads the sampled/slow/error traces the ethstats ingest server persists to
 * skynet.ingest_traces (migration 190) — each trace carries its per-stage
 * spans (parse/validate/db_persist/ws_broadcast) so the /network/ingest page
 * can render the waterfall. Also returns a per-stage latency summary
 * (avg/p50/p95/p99/max) computed over the returned window.
 *
 * Query params:
 *   limit         — 1..200 (default 50)
 *   node          — exact node name filter
 *   event         — ethstats event filter (hello/block/stats/…)
 *   minDurationMs — only traces at least this slow
 *   sinceMinutes  — lookback window, 1..1440 (default 60)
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
    const limit = parseInt(searchParams.get('limit') ?? '50', 10);
    if (!Number.isFinite(limit) || limit < 1 || limit > 200) {
      return NextResponse.json(
        { success: false, error: 'Invalid limit (expected 1-200)' },
        { status: 400 }
      );
    }
    const sinceMinutes = parseInt(searchParams.get('sinceMinutes') ?? '60', 10);
    if (!Number.isFinite(sinceMinutes) || sinceMinutes < 1 || sinceMinutes > 1440) {
      return NextResponse.json(
        { success: false, error: 'Invalid sinceMinutes (expected 1-1440)' },
        { status: 400 }
      );
    }
    const node = searchParams.get('node');
    const event = searchParams.get('event');
    const minDurationRaw = searchParams.get('minDurationMs');
    const minDurationMs = minDurationRaw === null ? null : parseInt(minDurationRaw, 10);
    if (minDurationRaw !== null && (!Number.isFinite(minDurationMs) || (minDurationMs as number) < 0)) {
      return NextResponse.json(
        { success: false, error: 'Invalid minDurationMs (expected a non-negative integer)' },
        { status: 400 }
      );
    }

    const conditions: string[] = [`started_at > NOW() - ($1 || ' minutes')::interval`];
    const params: unknown[] = [String(sinceMinutes)];
    if (node) {
      params.push(node);
      conditions.push(`node_name = $${params.length}`);
    }
    if (event) {
      params.push(event);
      conditions.push(`event = $${params.length}`);
    }
    if (minDurationMs !== null) {
      params.push(minDurationMs);
      conditions.push(`duration_ms >= $${params.length}`);
    }
    params.push(limit);

    let rows: TraceRow[];
    try {
      const result = await query<TraceRow>(
        `SELECT id, trace_id, event, node_name, chain_id, started_at,
                duration_ms, ok, error, spans
           FROM skynet.ingest_traces
          WHERE ${conditions.join(' AND ')}
          ORDER BY started_at DESC
          LIMIT $${params.length}`,
        params
      );
      rows = result.rows;
    } catch (error) {
      if (!isMissingRelation(error)) throw error;
      return NextResponse.json(
        {
          success: true,
          data: { available: false, count: 0, traces: [], stageStats: [] },
          timestamp: new Date().toISOString(),
        },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }

    const traces = rows.map((row) => ({
      id: Number(row.id),
      traceId: row.trace_id,
      event: row.event,
      nodeName: row.node_name,
      chainId: row.chain_id === null ? null : Number(row.chain_id),
      startedAt: row.started_at,
      durationMs: Number(row.duration_ms),
      ok: row.ok,
      error: row.error,
      spans: Array.isArray(row.spans) ? row.spans : [],
    }));

    const stageStats = summarizeStageLatencies(
      traces.map((t) => ({
        traceId: t.traceId,
        event: t.event,
        nodeName: t.nodeName ?? '',
        chainId: t.chainId ?? undefined,
        startedAtMs: new Date(t.startedAt).getTime(),
        durationMs: t.durationMs,
        ok: t.ok,
        spans: t.spans as IngestTrace['spans'],
      }))
    );

    return NextResponse.json(
      {
        success: true,
        data: {
          available: true,
          count: traces.length,
          traces,
          stageStats,
        },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (error: any) {
    console.error('Error fetching ingest traces:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch ingest traces' },
      { status: 500 }
    );
  }
}
