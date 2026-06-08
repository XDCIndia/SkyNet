-- Migration 024 Down: Drop all tables created in the up migration
-- WARNING: This will delete all data in these tables

BEGIN;

DROP TABLE IF EXISTS skynet.masternode_scores CASCADE;
DROP TABLE IF EXISTS skynet.masternode_metrics CASCADE;
DROP TABLE IF EXISTS skynet.masternode_history CASCADE;
DROP TABLE IF EXISTS skynet.consensus_health_scores CASCADE;
DROP TABLE IF EXISTS skynet.consensus_metrics CASCADE;
DROP TABLE IF EXISTS skynet.divergence_events CASCADE;
DROP TABLE IF EXISTS skynet.peers CASCADE;
DROP TABLE IF EXISTS skynet.node_logs CASCADE;
DROP TABLE IF EXISTS skynet.container_health CASCADE;

COMMIT;
