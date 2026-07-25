-- Migration 024: ethstats_stats_fields
-- Up
-- Adds the XDCStats/ethstats stats fields (issue #479, task T1):
--   - per-node ethstats fields on skynet.nodes (uptime, mining flag, pending tx,
--     last committed block info, node IP)
--   - per-block ethstats metrics on skynet.node_metrics (gas, difficulty, tx count,
--     block time, block receive timestamp)
--   - new skynet.stats_blocks table holding the ethstats recent-block feed per chain
-- All ADDs/CREATEs use IF NOT EXISTS so the migration is safe to re-run.

-- ─── skynet.nodes: ethstats node-level stats ─────────────────────────────────

ALTER TABLE skynet.nodes
  ADD COLUMN IF NOT EXISTS uptime_percent         REAL,
  ADD COLUMN IF NOT EXISTS mining                 BOOLEAN,
  ADD COLUMN IF NOT EXISTS pending_tx             INT,
  ADD COLUMN IF NOT EXISTS last_committed_number  BIGINT,
  ADD COLUMN IF NOT EXISTS last_committed_round   INT,
  ADD COLUMN IF NOT EXISTS last_committed_hash    VARCHAR(66),
  ADD COLUMN IF NOT EXISTS node_ip                VARCHAR(45);

-- ─── skynet.node_metrics: ethstats block-level stats ─────────────────────────

ALTER TABLE skynet.node_metrics
  ADD COLUMN IF NOT EXISTS gas_used          BIGINT,
  ADD COLUMN IF NOT EXISTS gas_limit         BIGINT,
  ADD COLUMN IF NOT EXISTS difficulty        NUMERIC,
  ADD COLUMN IF NOT EXISTS tx_count          INT,
  ADD COLUMN IF NOT EXISTS block_time        BIGINT,
  ADD COLUMN IF NOT EXISTS block_received_at TIMESTAMPTZ DEFAULT NOW();

-- ─── skynet.stats_blocks: ethstats recent-block feed ─────────────────────────

CREATE TABLE IF NOT EXISTS skynet.stats_blocks (
  chain_id      INT          NOT NULL,
  number        BIGINT       NOT NULL,
  hash          VARCHAR(66)  NOT NULL,
  miner         VARCHAR(66),
  tx_count      INT,
  gas_used      BIGINT,
  gas_limit     BIGINT,
  difficulty    NUMERIC,
  block_ts      TIMESTAMPTZ,
  first_seen_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (chain_id, hash)
);
CREATE INDEX IF NOT EXISTS idx_stats_blocks_chain_number
  ON skynet.stats_blocks (chain_id, number DESC);
