-- Migration 123 (up): skynet.peers — peer mesh relationships (issue #366).
--
-- The peer mesh service (dashboard/services/peer-mesh.ts) persists peer
-- observations and builds fleet topology from this table. It was missing,
-- causing recordPeerObservation to silently drop data and getMeshTopology
-- to return an empty edge list. One row per (node_id, peer_id) pair.

CREATE TABLE IF NOT EXISTS skynet.peers (
  id BIGSERIAL PRIMARY KEY,
  node_id UUID NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  peer_id TEXT NOT NULL,
  peer_name VARCHAR(200),
  latency_ms INT,
  is_trusted BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT peers_node_peer_unique UNIQUE (node_id, peer_id)
);

CREATE INDEX IF NOT EXISTS idx_peers_node_active
  ON skynet.peers (node_id, is_active);
