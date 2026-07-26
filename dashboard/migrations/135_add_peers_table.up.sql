-- Migration 135 (up): complete skynet.peers schema (issue #366).
--
-- services/peer-mesh.ts persists peer relationships into skynet.peers.
-- Migration 123 created the base table (id, node_id, peer_id, peer_name,
-- latency_ms, is_trusted, is_active, timestamps). This migration ensures the
-- full issue #366 schema exists — idempotent so it is safe whether or not
-- migration 123 has already run:
--
--   id              SERIAL PRIMARY KEY
--   node_id         UUID NOT NULL REFERENCES skynet.nodes(id)
--   peer_id         TEXT NOT NULL
--   enode           TEXT
--   name            TEXT
--   remote_address  TEXT
--   direction       TEXT
--   protocols       JSONB
--   last_seen       TIMESTAMPTZ DEFAULT NOW()
--   created_at      TIMESTAMPTZ DEFAULT NOW()
--   UNIQUE (node_id, peer_id)
--
-- plus an index on (node_id, last_seen).

CREATE TABLE IF NOT EXISTS skynet.peers (
  id SERIAL PRIMARY KEY,
  node_id UUID NOT NULL REFERENCES skynet.nodes(id),
  peer_id TEXT NOT NULL,
  enode TEXT,
  name TEXT,
  remote_address TEXT,
  direction TEXT,
  protocols JSONB,
  last_seen TIMESTAMPTZ DEFAULT NOW(),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT peers_node_peer_unique UNIQUE (node_id, peer_id)
);

-- Backfill any columns missing from the table created by migration 123.
ALTER TABLE skynet.peers ADD COLUMN IF NOT EXISTS enode TEXT;
ALTER TABLE skynet.peers ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE skynet.peers ADD COLUMN IF NOT EXISTS remote_address TEXT;
ALTER TABLE skynet.peers ADD COLUMN IF NOT EXISTS direction TEXT;
ALTER TABLE skynet.peers ADD COLUMN IF NOT EXISTS protocols JSONB;
ALTER TABLE skynet.peers ADD COLUMN IF NOT EXISTS last_seen TIMESTAMPTZ DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_peers_node_last_seen
  ON skynet.peers (node_id, last_seen);
