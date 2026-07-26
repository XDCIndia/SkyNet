/**
 * Historical client-diversity trend (issue #476).
 *
 * Daily snapshots live in skynet.client_diversity_snapshots (migration 110).
 * They are recorded lazily by the diversity API route: each uncached read
 * upserts one row per (day, chain, client) — last write of the day wins, so
 * today's trend point evolves with the fleet while past days stay frozen.
 *
 * Degrades gracefully by construction: when migration 110 has not been
 * applied yet (relation missing), snapshot writes are skipped and the trend
 * reads back empty — the callers then serve live-only data.
 */

import {
  aggregateClientDiversity,
  type ClientDiversityEntry,
} from './clients';

/** Minimal query interface — satisfied by lib/db's queryWithResilience. */
export type DiversityQueryFn = (
  text: string,
  params?: unknown[]
) => Promise<{ rows: unknown[] }>;

/** chain_id sentinel for the all-networks aggregate (migration 034 convention). */
export const ALL_NETWORKS_CHAIN_ID = -1;

export interface DiversitySnapshotRow {
  snapshot_date: string | Date;
  chain_id: number | string;
  client_key: string;
  client_name: string;
  node_count: number | string;
  /** pg returns NUMERIC as string. */
  share_pct: number | string;
}

export interface DiversityTrendPoint {
  /** ISO date, YYYY-MM-DD. */
  date: string;
  count: number;
  pct: number;
}

export interface DiversityTrendSeries {
  key: string;
  name: string;
  /** Points ascending by date. */
  points: DiversityTrendPoint[];
}

function toIsoDate(value: string | Date): string | null {
  const d = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

/**
 * Pivot raw snapshot rows into one series per client, points ascending by
 * date. Series are ordered by latest share descending so the chart legend
 * matches the live distribution ranking. Rows with unparseable dates are
 * dropped rather than corrupting the axis.
 */
export function buildDiversityTrend(rows: DiversitySnapshotRow[]): DiversityTrendSeries[] {
  const byKey = new Map<string, DiversityTrendSeries>();

  for (const row of rows) {
    const date = toIsoDate(row.snapshot_date);
    if (date == null) continue;
    const key = String(row.client_key);
    let series = byKey.get(key);
    if (!series) {
      series = { key, name: String(row.client_name), points: [] };
      byKey.set(key, series);
    }
    series.points.push({
      date,
      count: Number(row.node_count) || 0,
      pct: Number(row.share_pct) || 0,
    });
  }

  const latestPct = (s: DiversityTrendSeries) => {
    const last = s.points[s.points.length - 1];
    return last ? last.pct : 0;
  };

  return Array.from(byKey.values())
    .map(s => ({ ...s, points: s.points.sort((a, b) => a.date.localeCompare(b.date)) }))
    .sort((a, b) => latestPct(b) - latestPct(a) || a.name.localeCompare(b.name));
}

/** Postgres 42P01 — the snapshots table is not migrated in yet. */
function isMissingRelation(error: unknown): boolean {
  const e = error as { code?: string; message?: string } | null;
  return e?.code === '42P01' || Boolean(e?.message?.includes('does not exist'));
}

/**
 * Upsert today's snapshot rows for one scope (a chain, or ALL_NETWORKS_CHAIN_ID
 * for the fleet-wide aggregate). Returns false when there is nothing to record
 * or the snapshots table is missing; unexpected DB errors are rethrown.
 */
export async function recordDiversitySnapshot(
  queryFn: DiversityQueryFn,
  entries: ClientDiversityEntry[],
  chainId: number = ALL_NETWORKS_CHAIN_ID
): Promise<boolean> {
  const groups = aggregateClientDiversity(entries);
  if (groups.length === 0) return false;

  try {
    for (const g of groups) {
      await queryFn(
        `INSERT INTO skynet.client_diversity_snapshots
           (snapshot_date, chain_id, client_key, client_name, node_count, share_pct)
         VALUES (CURRENT_DATE, $1, $2, $3, $4, $5)
         ON CONFLICT (snapshot_date, chain_id, client_key)
         DO UPDATE SET client_name = EXCLUDED.client_name,
                       node_count  = EXCLUDED.node_count,
                       share_pct   = EXCLUDED.share_pct,
                       updated_at  = NOW()`,
        [chainId, g.key, g.name, g.count, g.pct]
      );
    }
    return true;
  } catch (error) {
    if (isMissingRelation(error)) return false;
    throw error;
  }
}

/**
 * Read back the last `days` of snapshots for one scope as per-client series.
 * Returns [] when the snapshots table is missing (pre-migration deployments).
 */
export async function fetchDiversityTrend(
  queryFn: DiversityQueryFn,
  days: number,
  chainId: number = ALL_NETWORKS_CHAIN_ID
): Promise<DiversityTrendSeries[]> {
  try {
    const result = await queryFn(
      `SELECT snapshot_date, chain_id, client_key, client_name, node_count, share_pct
       FROM skynet.client_diversity_snapshots
       WHERE chain_id = $1
         AND snapshot_date >= CURRENT_DATE - (($2::int - 1) * INTERVAL '1 day')
       ORDER BY snapshot_date ASC`,
      [chainId, days]
    );
    return buildDiversityTrend(result.rows as DiversitySnapshotRow[]);
  } catch (error) {
    if (isMissingRelation(error)) return [];
    throw error;
  }
}
