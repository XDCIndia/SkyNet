-- Migration 025: stats_views
-- Down
-- Drops the three stats views created by 025_stats_views.up.sql.
-- NOTE: the defensive skynet.nodes column adds (network, chain_id, client_type,
-- coinbase, last_seen, block_height, peer_count, status) are intentionally NOT
-- dropped — they may pre-date this migration on live databases and may hold
-- production data written by the ethstats ingestion path.

DROP VIEW IF EXISTS skynet.v_stats_network;
DROP VIEW IF EXISTS skynet.v_stats_charts;
DROP VIEW IF EXISTS skynet.v_stats_nodes;
