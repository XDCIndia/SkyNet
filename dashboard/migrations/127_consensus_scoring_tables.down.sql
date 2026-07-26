-- Rollback for 122_consensus_scoring_tables.up.sql
-- Drops the consensus scoring tables created for issue #368.
-- Table indexes are dropped implicitly with their tables.

DROP TABLE IF EXISTS skynet.masternode_history;
DROP TABLE IF EXISTS skynet.consensus_metrics;
DROP TABLE IF EXISTS skynet.masternode_metrics;
DROP TABLE IF EXISTS skynet.masternode_scores;
DROP TABLE IF EXISTS skynet.consensus_health_scores;
