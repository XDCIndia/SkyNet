-- XDC Client Diversity Radar (#476)
-- Daily snapshots of the verified-node client distribution for 30/90-day
-- trend views.

CREATE TABLE IF NOT EXISTS skynet.client_diversity_snapshots (
  id BIGSERIAL PRIMARY KEY,
  snapshot_date DATE NOT NULL,
  network VARCHAR(20) NOT NULL DEFAULT 'mainnet',
  client_type VARCHAR(40) NOT NULL,
  node_count INT NOT NULL,
  share NUMERIC(5,4) NOT NULL,               -- 0.0000–1.0000
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (snapshot_date, network, client_type)
);

CREATE INDEX IF NOT EXISTS idx_client_diversity_date
  ON skynet.client_diversity_snapshots (snapshot_date DESC);
