-- Migration 106 (up): per-epoch sealing-slot accountability cache (Issue #473).
--
-- Stores computed per-masternode sealing stats for one XDPoS 2.0 epoch
-- (900 blocks). Rows are produced by the sealing-accountability backfill job
-- from observed block data (skynet.stats_blocks) plus the epoch masternode
-- set (RPC), and act as the persistent cache for
-- GET /api/v1/consensus/sealing-accountability.

CREATE TABLE IF NOT EXISTS skynet.sealing_stats (
  epoch          INT          NOT NULL,
  masternode     VARCHAR(66)  NOT NULL,
  assigned_slots INT          NOT NULL DEFAULT 0,
  sealed_slots   INT          NOT NULL DEFAULT 0,
  missed_slots   INT          NOT NULL DEFAULT 0,
  seal_rate      NUMERIC(5,2) NOT NULL DEFAULT 0,
  source         VARCHAR(16)  NOT NULL DEFAULT 'computed',
  computed_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (epoch, masternode)
);

CREATE INDEX IF NOT EXISTS idx_sealing_stats_epoch
  ON skynet.sealing_stats (epoch DESC);
CREATE INDEX IF NOT EXISTS idx_sealing_stats_masternode
  ON skynet.sealing_stats (masternode, epoch DESC);
