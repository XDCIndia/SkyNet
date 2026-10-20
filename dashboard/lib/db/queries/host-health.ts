/**
 * SQL for skynet.node_host_health (migration 265, #1170 #1179-#1184).
 * Callers pass their own query function so the heartbeat route can run the
 * insert inside its transaction (SAVEPOINT-scoped) and jobs/routes use the pool.
 */

import type { HostHealth } from '@/lib/host-health';

export type QueryFn = (text: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>;

/** Minimum gap between stored samples per node; heartbeats arrive every ~30s. */
export const HOST_HEALTH_MIN_GAP_SEC = 55;

export const HOST_HEALTH_INSERT_SQL = `
  INSERT INTO skynet.node_host_health (node_id, boot_time, planned_maintenance, data)
  SELECT $1::uuid, to_timestamp($2::double precision), $3::boolean, $4::jsonb
   WHERE NOT EXISTS (
     SELECT 1 FROM skynet.node_host_health
      WHERE node_id = $1::uuid AND collected_at > NOW() - make_interval(secs => $5::double precision)
   )`;

export const HOST_HEALTH_LATEST_SQL = `
  SELECT collected_at, boot_time, planned_maintenance, data
    FROM skynet.node_host_health
   WHERE node_id = $1
   ORDER BY collected_at DESC
   LIMIT 1`;

export const HOST_HEALTH_SERIES_SQL = `
  SELECT collected_at, data
    FROM skynet.node_host_health
   WHERE node_id = $1 AND collected_at > NOW() - make_interval(hours => $2::int)
   ORDER BY collected_at ASC
   LIMIT 1500`;

/** Recent samples for every node (alert evaluation window). */
export const HOST_HEALTH_RECENT_SQL = `
  SELECT h.node_id, n.name AS node_name, h.collected_at, h.data
    FROM skynet.node_host_health h
    JOIN skynet.nodes n ON n.id = h.node_id
   WHERE h.collected_at > NOW() - make_interval(mins => $1::int)
   ORDER BY h.node_id, h.collected_at ASC`;

/** Distinct boot times per node over the reboot-detection window. */
export const HOST_HEALTH_BOOTS_SQL = `
  SELECT node_id, boot_time, bool_or(planned_maintenance) AS planned
    FROM skynet.node_host_health
   WHERE boot_time IS NOT NULL AND collected_at > NOW() - make_interval(hours => $1::int)
   GROUP BY node_id, boot_time
   ORDER BY node_id, boot_time ASC`;

export const HOST_HEALTH_PRUNE_SQL = `
  DELETE FROM skynet.node_host_health WHERE collected_at < NOW() - make_interval(days => $1::int)`;

/** Stores one sample (rate-limited per node). Returns true when a row was written. */
export async function insertHostHealth(q: QueryFn, nodeId: string, hh: HostHealth): Promise<boolean> {
  const res = await q(HOST_HEALTH_INSERT_SQL, [
    nodeId,
    hh.boot_time ?? null,
    hh.planned_maintenance === true,
    JSON.stringify(hh),
    HOST_HEALTH_MIN_GAP_SEC,
  ]);
  return (res.rowCount ?? 0) > 0;
}

export async function latestHostHealth(q: QueryFn, nodeId: string) {
  const res = await q(HOST_HEALTH_LATEST_SQL, [nodeId]);
  return res.rows[0] ?? null;
}

export async function hostHealthSeries(q: QueryFn, nodeId: string, hours: number) {
  const res = await q(HOST_HEALTH_SERIES_SQL, [nodeId, hours]);
  return res.rows;
}

export async function pruneHostHealth(q: QueryFn, retentionDays: number): Promise<number> {
  const res = await q(HOST_HEALTH_PRUNE_SQL, [retentionDays]);
  return res.rowCount ?? 0;
}
