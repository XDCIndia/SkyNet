/**
 * SQL for skynet.node_exec_metrics (migration 280, #1174): block-import timing
 * samples parsed from client logs by the agent.
 */

import type { BlockPerfSample } from '@/lib/block-perf';

export type QueryFn = (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;

export const EXEC_METRICS_INSERT_SQL = `
  INSERT INTO skynet.node_exec_metrics (node_id, ts, client, block_number, exec_ms, mgas_per_sec)
  SELECT $1::uuid, t.ts, t.client, t.block_number, t.exec_ms, t.mgas_per_sec
    FROM unnest($2::timestamptz[], $3::text[], $4::bigint[], $5::float8[], $6::float8[])
         AS t(ts, client, block_number, exec_ms, mgas_per_sec)`;

/** Per-client Mgas/s and execution-time percentiles over a window (fleet-wide, or one node). */
export const EXEC_METRICS_PERCENTILES_SQL = `
  SELECT m.client,
         COUNT(*)::int AS samples,
         COUNT(DISTINCT m.node_id)::int AS nodes,
         percentile_cont(0.5)  WITHIN GROUP (ORDER BY m.mgas_per_sec) AS mgas_p50,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY m.mgas_per_sec) AS mgas_p95,
         percentile_cont(0.5)  WITHIN GROUP (ORDER BY m.exec_ms) AS exec_ms_p50,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY m.exec_ms) AS exec_ms_p95
    FROM skynet.node_exec_metrics m
   WHERE m.ts > NOW() - make_interval(hours => $1::int)
     AND ($2::uuid IS NULL OR m.node_id = $2::uuid)
   GROUP BY m.client
   ORDER BY m.client`;

export const EXEC_METRICS_SERIES_SQL = `
  SELECT ts, client, block_number, exec_ms, mgas_per_sec
    FROM skynet.node_exec_metrics
   WHERE node_id = $1 AND ts > NOW() - make_interval(hours => $2::int)
   ORDER BY ts ASC
   LIMIT 500`;

export const EXEC_METRICS_PRUNE_SQL = `
  DELETE FROM skynet.node_exec_metrics WHERE ts < NOW() - make_interval(days => $1::int)`;

export async function insertExecMetrics(q: QueryFn, nodeId: string, samples: BlockPerfSample[], now = new Date()): Promise<number> {
  if (samples.length === 0) return 0;
  const res = await q(EXEC_METRICS_INSERT_SQL, [
    nodeId,
    samples.map((s) => s.ts ?? now.toISOString()),
    samples.map((s) => s.client),
    samples.map((s) => s.block_number ?? null),
    samples.map((s) => s.exec_ms ?? null),
    samples.map((s) => s.mgas_per_sec ?? null),
  ]);
  return res.rowCount ?? 0;
}

export async function execMetricsPercentiles(q: QueryFn, hours: number, nodeId: string | null) {
  return (await q(EXEC_METRICS_PERCENTILES_SQL, [hours, nodeId])).rows;
}

export async function execMetricsSeries(q: QueryFn, nodeId: string, hours: number) {
  return (await q(EXEC_METRICS_SERIES_SQL, [nodeId, hours])).rows;
}

export async function pruneExecMetrics(q: QueryFn, retentionDays: number): Promise<number> {
  return (await q(EXEC_METRICS_PRUNE_SQL, [retentionDays])).rowCount ?? 0;
}
