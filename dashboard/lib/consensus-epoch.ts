/**
 * Real current XDPoS epoch — Issue #835.
 *
 * `skynet.node_metrics.consensus_epoch` is NULL in all 4.7M+ rows: the Go
 * agent (agent/main.go) never computes or sends a `consensus` object at all
 * (grep confirms zero epoch/consensus references anywhere in agent/*.go), so
 * every route that read that column to answer "what's the current epoch?"
 * silently fell back to 0/empty rather than erroring — a bug invisible in
 * logs because nothing ever throws.
 *
 * `skynet.masternode_snapshots` is a genuine, populated alternative: #811's
 * MasternodeSnapshotCollector (lib/masternode-snapshot-collector.ts) polls
 * the live Validator contract every 5 minutes and upserts one row per
 * candidate keyed on (address, epoch), including the real epoch/round/
 * block_number the contract reported. Verified non-empty in production
 * (644+ rows and growing as of this fix).
 *
 * This is Option 3 from #835's own framing: rather than teach the agent to
 * compute and send a consensus_epoch value it has no source for today (that
 * would need a fleet-wide agent rollout to fix a column that already has a
 * working substitute), migrate consumers to the epoch masternode_snapshots
 * already carries. node_metrics.consensus_epoch itself is left in place
 * (dropping the column is a migration, out of scope here) but no longer
 * treated as authoritative by the consumers this change touches.
 */
import { queryOne } from './db';

export interface CurrentEpoch {
  epoch: number;
  round: number | null;
  blockNumber: number | null;
}

/**
 * The most recently observed XDPoS epoch, sourced from
 * skynet.masternode_snapshots. Returns null only when the collector hasn't
 * populated the table yet (fresh install, or the collector job is down —
 * both real "no data" states, not something to paper over with a fallback).
 */
export async function getCurrentEpoch(): Promise<CurrentEpoch | null> {
  const row = await queryOne<{ epoch: number; round: number | null; block_number: number | null }>(`
    SELECT epoch, round, block_number
    FROM skynet.masternode_snapshots
    WHERE chain_id = 50
    ORDER BY epoch DESC, block_number DESC NULLS LAST, collected_at DESC
    LIMIT 1
  `);
  if (!row) return null;
  return {
    epoch: Number(row.epoch),
    round: row.round == null ? null : Number(row.round),
    blockNumber: row.block_number == null ? null : Number(row.block_number),
  };
}

export default getCurrentEpoch;
