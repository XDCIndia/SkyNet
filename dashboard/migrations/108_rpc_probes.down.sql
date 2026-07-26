-- Migration 108: Synthetic RPC Probes — rollback
-- Drops the probe results table and its indexes.

DROP TABLE IF EXISTS skynet.rpc_probe_results;
