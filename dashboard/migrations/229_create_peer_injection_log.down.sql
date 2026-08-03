-- Reverse of 229. Drops the peer injection audit log.
--
-- Destructive: injection history is not reconstructible once dropped.
DROP INDEX IF EXISTS skynet.idx_peer_injection_log_node_time;
DROP TABLE IF EXISTS skynet.peer_injection_log;
