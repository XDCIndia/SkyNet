-- Migration 022: add_nodes_block_hash
-- Up
-- Adds block_hash to skynet.nodes — required by the ethstats ingestion path
-- (ethstats-ingest.ts upsert) and the fork-detection logic in the heartbeat
-- route (app/api/v1/nodes/[id]/heartbeat/route.ts).
ALTER TABLE skynet.nodes ADD COLUMN IF NOT EXISTS block_hash VARCHAR(66);
