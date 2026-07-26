-- Migration 131 (up): add missing fleet/status columns to nodes.
--
-- The fleet/status page queries email, telegram, ipv6, node_type, sync_mode,
-- enode, docker_image, agent_url, rpc_url, sync_percent, agent_key and api_key
-- from nodes. These columns were already present in schema.sql but were missing
-- from older dev databases. This migration makes the addition explicit and
-- idempotent.

ALTER TABLE skynet.nodes
  ADD COLUMN IF NOT EXISTS ipv6         INET,
  ADD COLUMN IF NOT EXISTS node_type    VARCHAR(50),
  ADD COLUMN IF NOT EXISTS sync_mode    VARCHAR(20),
  ADD COLUMN IF NOT EXISTS email        VARCHAR(255),
  ADD COLUMN IF NOT EXISTS telegram     VARCHAR(100),
  ADD COLUMN IF NOT EXISTS enode        TEXT,
  ADD COLUMN IF NOT EXISTS docker_image VARCHAR(255),
  ADD COLUMN IF NOT EXISTS agent_url    TEXT,
  ADD COLUMN IF NOT EXISTS rpc_url      TEXT,
  ADD COLUMN IF NOT EXISTS sync_percent REAL,
  ADD COLUMN IF NOT EXISTS agent_key    TEXT,
  ADD COLUMN IF NOT EXISTS api_key      TEXT;
