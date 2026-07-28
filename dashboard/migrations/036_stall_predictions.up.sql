-- Predictive Stall Detection (#478)
-- Records stall forecasts (predicted vs actual) so thresholds can be tuned
-- from real accuracy data.

CREATE TABLE IF NOT EXISTS skynet.stall_predictions (
  id BIGSERIAL PRIMARY KEY,
  node_id UUID NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  episode_id VARCHAR(80) NOT NULL,          -- dedup per episode
  level VARCHAR(10) NOT NULL
    CHECK (level IN ('watch', 'predicted')),
  stall_eta_minutes INT,
  confidence VARCHAR(6) NOT NULL DEFAULT 'low'
    CHECK (confidence IN ('low', 'medium', 'high')),
  reasons TEXT[] NOT NULL DEFAULT '{}',
  health_slope_per_hour NUMERIC,
  disk_fill_gb_per_hour NUMERIC,
  peer_decay_per_hour NUMERIC,
  predicted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  stalled_at TIMESTAMPTZ,                   -- actual stall observed
  outcome VARCHAR(12)
    CHECK (outcome IN ('stalled', 'recovered', 'expired')),
  resolved_at TIMESTAMPTZ
);

-- One open episode per node
CREATE UNIQUE INDEX IF NOT EXISTS idx_stall_predictions_open
  ON skynet.stall_predictions (node_id) WHERE outcome IS NULL;

CREATE INDEX IF NOT EXISTS idx_stall_predictions_node_time
  ON skynet.stall_predictions (node_id, predicted_at DESC);
