-- Migration #205 (extended) — close remaining schema drift on skynet.nodes
-- exposed by GET /api/v1/nodes after the COALESCE inet/text fix landed.
--
-- The list route SELECTs n.state_scheme, n.startup_params, n.db_engine,
-- n.storage_type — none of which existed on the nodes table. Adding them
-- here as nullable so the SELECT no longer 500s on a fresh-schema DB.
--
-- These columns are denormalized copies of metrics that the agent reports;
-- they get populated by the heartbeat route's UPSERT in a follow-up fix.
-- Idempotent (IF NOT EXISTS) — safe to re-run.

ALTER TABLE skynet.nodes
  ADD COLUMN IF NOT EXISTS state_scheme    VARCHAR(20),  -- 'hbss' | 'pbss' | etc.
  ADD COLUMN IF NOT EXISTS startup_params  TEXT,          -- launch flags / docker cmd args
  ADD COLUMN IF NOT EXISTS db_engine       VARCHAR(50),   -- 'pebble' | 'leveldb' | etc.
  ADD COLUMN IF NOT EXISTS storage_type    VARCHAR(20);   -- 'NVMe' | 'SSD' | 'HDD'
