-- Migration 115 (down): drop the P2P census table (issue #489).

DROP INDEX IF EXISTS skynet.idx_p2p_peers_probed;
DROP INDEX IF EXISTS skynet.idx_p2p_peers_alive_seen;
DROP INDEX IF EXISTS skynet.idx_p2p_peers_identity;
DROP TABLE IF EXISTS skynet.p2p_peers;
