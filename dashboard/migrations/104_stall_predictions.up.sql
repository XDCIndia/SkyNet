-- Migration 104 (up): skynet.stall_predictions (#478).
--
-- Predicted-vs-actual feedback loop for the predictive stall detector
-- (lib/stall-predictor.ts + StallPredictor background job). Every time the
-- 5-minute job flags a node as watch/predicted it appends a row keyed by
-- episode_id; when the episode closes the job records whether the stall
-- actually occurred so thresholds can be tuned from real accuracy data.

CREATE TABLE IF NOT EXISTS skynet.stall_predictions (
  id                       BIGSERIAL PRIMARY KEY,
  node_id                  UUID NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  episode_id               UUID NOT NULL,
  level                    VARCHAR(20) NOT NULL CHECK (level IN ('watch', 'predicted')),
  eta_minutes              INT,
  confidence               REAL NOT NULL DEFAULT 0,
  reason_codes             TEXT[] NOT NULL DEFAULT '{}',
  current_rate_per_min     REAL,
  baseline_rate_per_min    REAL,
  fleet_median_rate_per_min REAL,
  predicted_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- outcome (feedback loop): filled when the episode closes
  stall_occurred           BOOLEAN,
  outcome_recorded_at      TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_stall_predictions_node_time
  ON skynet.stall_predictions (node_id, predicted_at DESC);

-- One open episode lookup per node per job run — keep it partial and small.
CREATE INDEX IF NOT EXISTS idx_stall_predictions_open
  ON skynet.stall_predictions (node_id, predicted_at DESC)
  WHERE outcome_recorded_at IS NULL;
