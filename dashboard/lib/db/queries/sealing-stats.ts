/**
 * skynet.sealing_stats reads for the missed-seal alert rules (#1169) and the
 * validators API. One row per (epoch, masternode); written by
 * lib/sealing-accountability.ts (migration 106). Every function takes an
 * executor `exec(sql, params?)` like node-metrics-internal.ts, so callers keep
 * their own transport and tests pass a stub.
 */

export type Exec<R = any> = (sql: string, params?: any[]) => Promise<R>;

export interface SealingStatRow {
  epoch: number;
  masternode: string;
  assigned_slots: number;
  missed_slots: number;
}

/** Rows for the most recent `epochs` distinct epochs that have any stats. */
export function recentSealingRows(
  exec: Exec<{ rows: SealingStatRow[] }>,
  epochs: number
): Promise<{ rows: SealingStatRow[] }> {
  return exec(
    `SELECT epoch, LOWER(masternode) AS masternode, assigned_slots, missed_slots
       FROM skynet.sealing_stats
      WHERE epoch IN (SELECT DISTINCT epoch FROM skynet.sealing_stats
                      ORDER BY epoch DESC LIMIT $1)
      ORDER BY epoch DESC`,
    [epochs]
  );
}

/** Coinbase addresses of active registered nodes (skynet.nodes, not node_metrics). */
export function registeredCoinbases(
  exec: Exec<{ rows: Array<{ coinbase: string }> }>
): Promise<{ rows: Array<{ coinbase: string }> }> {
  return exec(
    `SELECT DISTINCT LOWER(coinbase) AS coinbase
       FROM skynet.nodes
      WHERE is_active = true AND coinbase IS NOT NULL AND coinbase <> ''`
  );
}
