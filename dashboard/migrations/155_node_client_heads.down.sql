-- Rollback for 153_node_client_heads.up.sql
-- Drops the per-node multi-client head table created for Epic #474.
-- Indexes are dropped implicitly with it.

DROP TABLE IF EXISTS skynet.node_client_heads;
