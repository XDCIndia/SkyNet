/** SQL for the compact widget endpoints (#1167). Read-only, small result sets. */
import { queryOne } from '@/lib/db';

export interface MasternodeWidgetRow {
  status: string | null;
  last_reward_wei: string | null;
  last_reward_epoch: number | null;
  unresolved_alerts: string;
  /** Latest epoch with sealing stats (same epoch rule as lib/masternode-metrics.ts); null when unmeasured. */
  assigned_slots: number | null;
  missed_slots: number | null;
}

/** Null when the address has never appeared in a masternode snapshot. */
export function fetchMasternodeWidgetRow(address: string): Promise<MasternodeWidgetRow | null> {
  return queryOne<MasternodeWidgetRow>(
    `SELECT s.status,
            r.reward_wei::text AS last_reward_wei,
            r.epoch            AS last_reward_epoch,
            (SELECT COUNT(*) FROM skynet.incidents i
               JOIN skynet.nodes n ON n.id = i.node_id
              WHERE lower(n.coinbase) = $1 AND i.status IN ('active','acknowledged'))::text AS unresolved_alerts,
            ss.assigned_slots, ss.missed_slots
       FROM (SELECT status FROM skynet.masternode_snapshots
              WHERE chain_id = 50 AND lower(address) = $1 ORDER BY collected_at DESC LIMIT 1) s
       LEFT JOIN LATERAL (SELECT reward_wei, epoch FROM skynet.reward_ledger
              WHERE address = $1 ORDER BY epoch DESC LIMIT 1) r ON true
       LEFT JOIN skynet.sealing_stats ss
              ON lower(ss.masternode) = $1
             AND ss.epoch = (SELECT MAX(epoch) FROM skynet.sealing_stats)`,
    [address],
  );
}

export interface FleetWidgetRow {
  total: string;
  online: string;
  unresolved_alerts: string;
}

export function fetchFleetWidgetRow(): Promise<FleetWidgetRow | null> {
  return queryOne<FleetWidgetRow>(
    `SELECT COUNT(*)::text AS total,
            COUNT(*) FILTER (WHERE last_heartbeat > NOW() - INTERVAL '5 minutes')::text AS online,
            (SELECT COUNT(*) FROM skynet.incidents WHERE status IN ('active','acknowledged'))::text AS unresolved_alerts
       FROM skynet.nodes WHERE is_active = true`,
  );
}
