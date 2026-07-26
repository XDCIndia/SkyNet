-- Migration 135 (down): remove the issue #366 additions to skynet.peers.
--
-- Only drops the index and columns added by this migration. The base table
-- itself is owned by migration 123 (123_peers.down.sql drops it).

DROP INDEX IF EXISTS skynet.idx_peers_node_last_seen;

ALTER TABLE skynet.peers DROP COLUMN IF EXISTS last_seen;
ALTER TABLE skynet.peers DROP COLUMN IF EXISTS protocols;
ALTER TABLE skynet.peers DROP COLUMN IF EXISTS direction;
ALTER TABLE skynet.peers DROP COLUMN IF EXISTS remote_address;
ALTER TABLE skynet.peers DROP COLUMN IF EXISTS name;
ALTER TABLE skynet.peers DROP COLUMN IF EXISTS enode;
