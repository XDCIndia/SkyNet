-- Migration 026: add_nodes_last_heartbeat
-- Up
-- Fixes schema drift: lib/ethstats-ingest.ts (node upsert), lib/alert-trigger-engine.ts
-- (offline detection) and lib/websocket.ts (node status broadcast) all read/write
-- skynet.nodes.last_heartbeat, but no migration created the column — only
-- last_seen exists (migration 011). Add it and backfill from last_seen so
-- existing rows keep a sane heartbeat value.

ALTER TABLE skynet.nodes
  ADD COLUMN IF NOT EXISTS last_heartbeat TIMESTAMPTZ;

UPDATE skynet.nodes
   SET last_heartbeat = last_seen
 WHERE last_heartbeat IS NULL
   AND last_seen IS NOT NULL;
