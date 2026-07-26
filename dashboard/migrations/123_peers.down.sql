-- Migration 123 (down): drop the peer mesh table (issue #366).

DROP INDEX IF EXISTS skynet.idx_peers_node_active;
DROP TABLE IF EXISTS skynet.peers;
