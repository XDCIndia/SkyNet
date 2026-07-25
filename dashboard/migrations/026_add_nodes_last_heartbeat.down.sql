-- Migration 026: add_nodes_last_heartbeat
-- Down

ALTER TABLE skynet.nodes DROP COLUMN IF EXISTS last_heartbeat;
