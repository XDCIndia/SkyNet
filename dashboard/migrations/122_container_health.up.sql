-- Migration 122 (up): skynet.container_health table (Issue #364)
--
-- The container health checker (dashboard/services/health-checker.ts) persists
-- per-node container health state so it can detect healthy/unhealthy
-- transitions and fire alerts. Its upsert uses ON CONFLICT (node_id), which
-- requires a UNIQUE constraint on node_id — one row per node.
--
--   health_status / previous_status — current and prior status, used to
--                                     detect transitions.
--   fail_streak                     — consecutive failed checks, reset on
--                                     healthy/starting; drives re-alerting.
--   checked_at                      — last check timestamp.
--
-- Idempotent. Rollback: 122_container_health.down.sql

CREATE TABLE IF NOT EXISTS skynet.container_health (
  node_id         UUID        PRIMARY KEY REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  container_name  VARCHAR(120) NOT NULL DEFAULT 'xdc-node',
  health_status   VARCHAR(20)  NOT NULL DEFAULT 'unknown',
  previous_status VARCHAR(20),
  fail_streak     INT          NOT NULL DEFAULT 0,
  checked_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT container_health_status_check
    CHECK (health_status IN ('healthy', 'unhealthy', 'starting', 'unknown'))
);

CREATE INDEX IF NOT EXISTS idx_container_health_status
  ON skynet.container_health (health_status)
  WHERE health_status <> 'healthy';

COMMENT ON TABLE skynet.container_health IS 'Latest container health state per node, written by the health checker service (Issue #364)';
