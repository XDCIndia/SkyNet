import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { z } from 'zod';

const QuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(30).optional().default(7),
});

/** Postgres 42P01 — the network_health table is not migrated in yet. */
function isMissingRelation(error: unknown): boolean {
  const e = error as { code?: string; message?: string } | null;
  return e?.code === '42P01' || Boolean(e?.message?.includes('does not exist'));
}

export interface ExecutiveTrendPoint {
  date: string;
  nodes: number;
  height: number;
  sync: number;
  uptime: number;
}

/**
 * GET /api/v1/executive/trends
 *
 * Real fleet-aggregate history for the executive dashboard's KPI
 * sparklines (issue #97) — total nodes, network block height, average
 * sync %, and fleet uptime/health score, bucketed by day.
 *
 * Reads skynet.network_health, which already carries the fleet-wide
 * aggregate every ~5 minutes (total_nodes, healthy_nodes, max_block_height,
 * avg_sync_percent, health_score). That table is a few thousand rows over
 * any realistic window, versus node_metrics' ~3.5M raw per-node rows — so
 * this avoids ever needing to aggregate node_metrics directly for a
 * fleet-wide trend. Query params: days (1-30, default 7).
 *
 * Degrades gracefully: if network_health is missing (pre-migration), or
 * has no rows in range, returns an empty series with 200 rather than 500.
 */
async function getHandler(request: NextRequest) {
  const { searchParams } = new URL(request.url);

  const validationResult = QuerySchema.safeParse({
    days: searchParams.get('days') || '7',
  });

  if (!validationResult.success) {
    return NextResponse.json(
      { error: 'Invalid query parameters', details: validationResult.error.errors },
      { status: 400 }
    );
  }

  const { days } = validationResult.data;

  let rows: Array<Record<string, unknown>> = [];
  try {
    rows = await queryAll(
      `SELECT
         DATE(collected_at) AS date,
         ROUND(AVG(total_nodes)) AS total_nodes,
         MAX(max_block_height) AS max_block_height,
         ROUND(AVG(avg_sync_percent)::numeric, 2) AS avg_sync_percent,
         ROUND(AVG(health_score)) AS health_score
       FROM skynet.network_health
       WHERE collected_at > NOW() - ($1 || ' days')::interval
       GROUP BY DATE(collected_at)
       ORDER BY date ASC`,
      [days]
    );
  } catch (error) {
    if (!isMissingRelation(error)) throw error;
    rows = [];
  }

  const series: ExecutiveTrendPoint[] = rows.map((row) => ({
    date: row.date instanceof Date ? row.date.toISOString().split('T')[0]! : String(row.date),
    nodes: Number(row.total_nodes) || 0,
    height: Number(row.max_block_height) || 0,
    sync: Number(row.avg_sync_percent) || 0,
    uptime: Number(row.health_score) || 0,
  }));

  return NextResponse.json({
    success: true,
    data: {
      days,
      series,
    },
  });
}

export const GET = withErrorHandling(getHandler);
