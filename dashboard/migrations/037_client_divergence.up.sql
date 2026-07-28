-- Fleet-Wide Multi-Client Divergence Watchdog (#474)
-- Latest head per (node, client) from heartbeat `clients[]`, plus a history
-- of intra-node cross-client divergence events.

CREATE TABLE IF NOT EXISTS skynet.node_client_heads (
  node_id UUID NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  client_type VARCHAR(40) NOT NULL,
  client_version VARCHAR(120),
  block_height BIGINT,
  head_hash VARCHAR(66),
  hash_agrees BOOLEAN,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (node_id, client_type)
);

CREATE TABLE IF NOT EXISTS skynet.client_divergence_events (
  id BIGSERIAL PRIMARY KEY,
  node_id UUID NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  fingerprint VARCHAR(160) NOT NULL UNIQUE,   -- dedup identical divergence
  state VARCHAR(10) NOT NULL CHECK (state IN ('lagging', 'diverged')),
  detail JSONB,
  detected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_client_divergence_node_time
  ON skynet.client_divergence_events (node_id, detected_at DESC);
