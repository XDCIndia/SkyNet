/**
 * Reads behind the xdc_masternode_* Prometheus series (#1164). Executor
 * pattern like sealing-stats.ts: callers own transport, tests pass a stub.
 * Every query is LIMIT-bounded by the caller's series cap.
 */

export type Exec<R = any> = (sql: string, params?: any[]) => Promise<R>;

export interface MasternodeSnapshotRow {
  address: string;
  status: string;
  stake_xdc: string | null;
  epoch: number | null;
  round: number | null;
}

/** Latest-epoch masternode set (active + standby + penalized), newest snapshot per address. */
export function latestMasternodeSnapshots(
  exec: Exec<{ rows: MasternodeSnapshotRow[] }>,
  limit: number
): Promise<{ rows: MasternodeSnapshotRow[] }> {
  return exec(
    `SELECT DISTINCT ON (address)
            LOWER(address) AS address, status, stake_xdc, epoch, round
       FROM skynet.masternode_snapshots
      WHERE chain_id = 50
        AND epoch = (SELECT MAX(epoch) FROM skynet.masternode_snapshots WHERE chain_id = 50)
      ORDER BY address, collected_at DESC
      LIMIT $1`,
    [limit]
  );
}

/** Lifetime recorded reward per address, in XDC (wei / 1e18). */
export function rewardTotalsXdc(
  exec: Exec<{ rows: Array<{ address: string; rewards_xdc: string }> }>,
  addresses: string[]
): Promise<{ rows: Array<{ address: string; rewards_xdc: string }> }> {
  return exec(
    `SELECT LOWER(address) AS address, (SUM(reward_wei) / 1e18)::text AS rewards_xdc
       FROM skynet.reward_ledger
      WHERE LOWER(address) = ANY($1)
      GROUP BY LOWER(address)`,
    [addresses]
  );
}

/** Count of 'penalized' events per address (lifetime). */
export function penaltyCounts(
  exec: Exec<{ rows: Array<{ address: string; penalties: string }> }>,
  addresses: string[]
): Promise<{ rows: Array<{ address: string; penalties: string }> }> {
  return exec(
    `SELECT LOWER(address) AS address, COUNT(*)::text AS penalties
       FROM skynet.penalty_events
      WHERE event_type = 'penalized' AND LOWER(address) = ANY($1)
      GROUP BY LOWER(address)`,
    [addresses]
  );
}
