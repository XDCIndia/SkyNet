-- Migration 155 (up): per-node multi-client head tracking (Epic #474).
--
-- Nodes that run several XDC clients side-by-side (geth + erigon + reth …)
-- report each client's head in the heartbeat `clients[]` payload. This table
-- stores the latest reported head per (node, client) pair — the input for
-- the ClientHeadDivergenceDetector job (services/background-jobs.ts), which
-- compares head hashes across all (node, client) observers at the same
-- block height, including multiple clients on the SAME node.
--
-- One row per (node_id, client_type): upsert semantics, always the freshest
-- report. History of actual mismatches lives in skynet.block_divergence_events
-- (migrations 006/116), not here.

CREATE TABLE IF NOT EXISTS skynet.node_client_heads (
  node_id        UUID         NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  client_type    VARCHAR(50)  NOT NULL,
  client_version VARCHAR(200),
  block_height   BIGINT       NOT NULL,
  block_hash     TEXT,
  is_syncing     BOOLEAN      NOT NULL DEFAULT false,
  reported_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  PRIMARY KEY (node_id, client_type)
);

-- The divergence job groups rows by block_height.
CREATE INDEX IF NOT EXISTS idx_node_client_heads_height
  ON skynet.node_client_heads (block_height DESC);

-- Staleness filtering: only recently-reported heads participate in comparison.
CREATE INDEX IF NOT EXISTS idx_node_client_heads_reported
  ON skynet.node_client_heads (reported_at DESC);

COMMENT ON TABLE skynet.node_client_heads IS 'Latest reported chain head per (node, client) pair for the multi-client divergence watchdog (#474)';
