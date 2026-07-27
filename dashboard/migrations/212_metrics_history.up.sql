-- Migration 212 (up): skynet.metrics_history table (Issue #365)
--
-- The unified telemetry service (dashboard/services/unified-telemetry.ts)
-- persists time-series samples here after updating skynet.nodes. This keeps
-- the hot node_metrics hypertable focused on real-time ingestion while the
-- dashboard keeps a regular history of canonical telemetry samples per node.
--
-- Idempotent. Rollback: 212_metrics_history.down.sql

CREATE TABLE IF NOT EXISTS skynet.metrics_history (
  id              BIGSERIAL PRIMARY KEY,
  node_id         UUID REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  block_height    BIGINT,
  peer_count      INT,
  sync_percent    REAL,
  cpu_percent     REAL,
  memory_percent  REAL,
  disk_percent    REAL,
  recorded_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_metrics_history_node_recorded
  ON skynet.metrics_history (node_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_metrics_history_recorded
  ON skynet.metrics_history (recorded_at DESC);

COMMENT ON TABLE skynet.metrics_history IS 'Canonical telemetry sample history written by the unified telemetry service (Issue #365)';
