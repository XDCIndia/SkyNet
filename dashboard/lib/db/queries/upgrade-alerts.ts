/**
 * SQL for the hard-fork countdown alerts (#1158): the sent-offset ledger
 * (migration 261) and the live-node client versions. Executor-injected like
 * sealing-stats.ts so tests pass a stub.
 */

export type Exec<R = any> = (sql: string, params?: any[]) => Promise<R>;

/** True when this call claimed the (chain, upgrade, offset) slot; false when it was already taken. */
export async function claimUpgradeAlert(
  exec: Exec<{ rows: unknown[] }>,
  chainId: number,
  upgradeId: string,
  offsetHours: number
): Promise<boolean> {
  const res = await exec(
    `INSERT INTO skynet.upgrade_alert_sent (chain_id, upgrade_id, offset_hours)
     VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING
     RETURNING 1`,
    [chainId, upgradeId, offsetHours]
  );
  return res.rows.length > 0;
}

/** Give a claim back (delivery failed, retry on the next tick). */
export function releaseUpgradeAlert(
  exec: Exec,
  chainId: number,
  upgradeId: string,
  offsetHours: number
): Promise<unknown> {
  return exec(
    `DELETE FROM skynet.upgrade_alert_sent
      WHERE chain_id = $1 AND upgrade_id = $2 AND offset_hours = $3`,
    [chainId, upgradeId, offsetHours]
  );
}

export interface LiveNodeVersionRow {
  name: string;
  client_type: string | null;
  client_version: string | null;
}

/** Nodes seen in the last 15 minutes on `chainId`. */
export function liveNodeVersions(
  exec: Exec<{ rows: LiveNodeVersionRow[] }>,
  chainId: number
): Promise<{ rows: LiveNodeVersionRow[] }> {
  return exec(
    `SELECT name, client_type, client_version
       FROM skynet.v_stats_nodes
      WHERE last_seen >= NOW() - INTERVAL '15 minutes' AND chain_id = $1
      ORDER BY name`,
    [chainId]
  );
}
