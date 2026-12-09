/**
 * Storage for active PQ probe results (migration 306). The worker writes; pq-status reads the latest per target.
 * Server only. The web client is loaded lazily so the standalone worker (which writes through its own pool) never loads it.
 */
import type { StoredProbe, TlsProbeResult } from './pq-probe/classify';

export interface Queryable { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }
export type ProbeLayer = 'rpc_tls';

/** Results older than this are not read at all (a removed target must not hold the row at Unknown for days). */
export const PROBE_READ_WINDOW = '1 hour';
export const PROBE_RETENTION_DAYS = 7;

export async function insertProbe(db: Queryable, r: { chainId: number; layer: ProbeLayer; region: string; targetLabel: string; probedAt: Date; ok: boolean; result: TlsProbeResult }): Promise<void> {
  await db.query(
    `INSERT INTO skynet.pq_probe_results (chain_id, layer, region, target_label, probed_at, ok, result) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [r.chainId, r.layer, r.region, r.targetLabel, r.probedAt.toISOString(), r.ok, JSON.stringify(r.result)],
  );
}

/** Drop rows past retention. Returns the number deleted. */
export async function pruneProbes(db: Queryable, days = PROBE_RETENTION_DAYS): Promise<number> {
  const r = await db.query(`DELETE FROM skynet.pq_probe_results WHERE probed_at < now() - ($1::int * interval '1 day')`, [days]) as { rowCount?: number };
  return r.rowCount ?? 0;
}

/** Latest probe per (target, region) within the read window, newest first within each target. */
export async function latestProbes(chainId: number, layer: ProbeLayer = 'rpc_tls', run: (sql: string, params: unknown[]) => Promise<{ rows: any[] }> = (sql, params) => import('./db').then((m) => m.query(sql, params))): Promise<StoredProbe[]> {
  const r = await run(
    `SELECT DISTINCT ON (target_label, region) target_label, region, probed_at, ok, result
       FROM skynet.pq_probe_results
      WHERE chain_id = $1 AND layer = $2 AND probed_at > now() - interval '${PROBE_READ_WINDOW}'
      ORDER BY target_label, region, probed_at DESC`,
    [chainId, layer],
  );
  return r.rows.map((x: any) => ({ targetLabel: String(x.target_label), region: String(x.region), probedAt: new Date(x.probed_at).toISOString(), ok: !!x.ok, result: x.result as TlsProbeResult }));
}
