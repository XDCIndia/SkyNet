-- Migration 182 (up): extend skynet.node_logs for agent log shipping (Issue #700).
--
-- The agent (agent/logship.go) tails each node's client log and ships
-- batches to POST /api/v1/logs/ingest. Two new columns keep the agent-side
-- context next to the stored line:
--   logged_at — agent-side collection time. Batches buffered in the
--               store-and-forward spool can arrive long after the lines were
--               written, so collected_at (receipt time) alone would
--               misorder replayed history.
--   source    — name of the tailed log file (e.g. "xdc.log"), so nodes
--               shipping more than one log stream stay distinguishable.
-- The level index supports the fleet log search filter
-- (GET /api/v1/fleet/logs).

ALTER TABLE skynet.node_logs
  ADD COLUMN IF NOT EXISTS logged_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS source    VARCHAR(200);

CREATE INDEX IF NOT EXISTS idx_node_logs_level_collected
  ON skynet.node_logs (level, collected_at DESC);
