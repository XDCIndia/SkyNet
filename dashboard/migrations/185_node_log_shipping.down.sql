-- Migration 182 (down): remove log-shipping columns from skynet.node_logs.
-- NOTE: dropping columns is destructive; only run this on a fresh restore.
DROP INDEX IF EXISTS skynet.idx_node_logs_level_collected;

ALTER TABLE skynet.node_logs
  DROP COLUMN IF EXISTS source,
  DROP COLUMN IF EXISTS logged_at;
