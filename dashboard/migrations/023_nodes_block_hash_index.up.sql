-- Migration 023: nodes_block_hash_index
-- Up
-- Partial index on skynet.nodes(block_hash) to speed fork-detection lookups.
-- The heartbeat route (app/api/v1/nodes/[id]/heartbeat/route.ts) compares
-- block_hash across nodes at the same height, and the ethstats ingestion path
-- upserts it on every block. Mirrors idx_metrics_block_hash on node_metrics.
-- Depends on migration 022 (which adds the block_hash column to skynet.nodes).
CREATE INDEX IF NOT EXISTS idx_nodes_block_hash ON skynet.nodes (block_hash) WHERE block_hash IS NOT NULL;
