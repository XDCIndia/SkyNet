-- Migration 024: ethstats_stats_fields
-- Down
DROP INDEX IF EXISTS skynet.idx_stats_blocks_chain_number;
DROP TABLE IF EXISTS skynet.stats_blocks;

ALTER TABLE skynet.node_metrics
  DROP COLUMN IF EXISTS gas_used,
  DROP COLUMN IF EXISTS gas_limit,
  DROP COLUMN IF EXISTS difficulty,
  DROP COLUMN IF EXISTS tx_count,
  DROP COLUMN IF EXISTS block_time,
  DROP COLUMN IF EXISTS block_received_at;

ALTER TABLE skynet.nodes
  DROP COLUMN IF EXISTS uptime_percent,
  DROP COLUMN IF EXISTS mining,
  DROP COLUMN IF EXISTS pending_tx,
  DROP COLUMN IF EXISTS last_committed_number,
  DROP COLUMN IF EXISTS last_committed_round,
  DROP COLUMN IF EXISTS last_committed_hash,
  DROP COLUMN IF EXISTS node_ip;
