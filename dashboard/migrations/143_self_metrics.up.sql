-- Issue #690: SkyNet self-monitoring — who watches the watcher
-- Creates skynet.self_metrics, a small key/value store where SkyNet's own
-- processes publish meta-observability samples about themselves:
--   - the collector (Next.js process) writes cycle duration, DB write
--     latency, nodes collected/failed, and cumulative error counts;
--   - the standalone ws-server process writes WebSocket queue depth and
--     connected-client counts.
-- The public /api/v1/health beacon and the /api/v1/self-monitoring endpoint
-- read this table to report component up/down and pipeline freshness.
-- One row per metric name (upserted on every sample).
CREATE TABLE IF NOT EXISTS skynet.self_metrics (
  metric     TEXT PRIMARY KEY,
  value      DOUBLE PRECISION NOT NULL,
  detail     JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE skynet.self_metrics IS 'SkyNet self-monitoring samples (ingestor/collector/WS meta-metrics); written by collector + ws-server, read by /api/v1/health and /api/v1/self-monitoring (#690)';
