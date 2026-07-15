-- Schema drift fix: heartbeat route expects these columns on skynet.nodes
ALTER TABLE skynet.nodes
  ADD COLUMN IF NOT EXISTS network VARCHAR(20),
  ADD COLUMN IF NOT EXISTS status VARCHAR(20),
  ADD COLUMN IF NOT EXISTS last_heartbeat TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS last_seen TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS block_height BIGINT,
  ADD COLUMN IF NOT EXISTS peer_count INT,
  ADD COLUMN IF NOT EXISTS client_type VARCHAR(50),
  ADD COLUMN IF NOT EXISTS ipv4 INET,
  ADD COLUMN IF NOT EXISTS coinbase VARCHAR(50),
  ADD COLUMN IF NOT EXISTS docker_image VARCHAR(200),
  ADD COLUMN IF NOT EXISTS chain_id BIGINT;

CREATE INDEX IF NOT EXISTS idx_nodes_network ON skynet.nodes (network);
CREATE INDEX IF NOT EXISTS idx_nodes_status ON skynet.nodes (status);
CREATE INDEX IF NOT EXISTS idx_nodes_last_seen ON skynet.nodes (last_seen);
CREATE INDEX IF NOT EXISTS idx_nodes_last_heartbeat ON skynet.nodes (last_heartbeat);
