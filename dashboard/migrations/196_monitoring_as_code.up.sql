-- Migration 196 — Monitoring-as-code (Issue #682)
--
-- Monitoring checks and alert rules are declared in versioned config files
-- (dashboard/config/monitoring/*.json) and synced into the database by
-- lib/monitoring-as-code.ts via POST /api/v1/monitoring/config. Each
-- config-managed row carries:
--
--   config_slug    — stable kebab-case identifier from the config file;
--                    the deterministic upsert key (NULL for UI/API-created
--                    rows, which the sync never touches)
--   config_version — content hash of the config set that last wrote the row,
--                    so GET /api/v1/monitoring/config can report drift
--                    between git and the live DB
--
--   skynet.monitoring_checks — declarative check desired-state (HTTP/TCP
--     endpoint probes). The table is the source of truth a probe runner
--     consumes; the sync only manages rows whose config_slug came from a
--     config file.
--
-- Prerequisite: migrations 149 (hysteresis columns) and 159 (composite
-- columns) — the sync writes the full alert_rules column set.
--
-- Idempotent. Rollback: 196_monitoring_as_code.down.sql

-- 1. Alert rules: config-managed identity + applied-version stamp ──────────
ALTER TABLE skynet.alert_rules
  ADD COLUMN IF NOT EXISTS config_slug TEXT,
  ADD COLUMN IF NOT EXISTS config_version TEXT;

-- Postgres unique indexes treat NULLs as distinct, so UI/API-created rules
-- (config_slug NULL) never collide; config slugs are unique.
CREATE UNIQUE INDEX IF NOT EXISTS idx_alert_rules_config_slug
  ON skynet.alert_rules (config_slug);

COMMENT ON COLUMN skynet.alert_rules.config_slug IS
  '#682 monitoring-as-code: slug of the config-file rule this row was synced from; NULL = managed via UI/API';
COMMENT ON COLUMN skynet.alert_rules.config_version IS
  '#682 monitoring-as-code: content hash of the config set that last synced this row (drift detection)';

-- 2. Monitoring checks desired-state table ─────────────────────────────────
CREATE TABLE IF NOT EXISTS skynet.monitoring_checks (
  id               BIGSERIAL PRIMARY KEY,
  config_slug      TEXT NOT NULL UNIQUE,
  name             TEXT NOT NULL,
  description      TEXT,
  check_type       TEXT NOT NULL CHECK (check_type IN ('http', 'tcp')),
  target           TEXT NOT NULL,
  interval_seconds INT  NOT NULL DEFAULT 60,
  timeout_seconds  INT  NOT NULL DEFAULT 10,
  expected_status  INT,                    -- http checks only
  severity         TEXT NOT NULL DEFAULT 'warning'
                   CHECK (severity IN ('critical', 'warning', 'info')),
  enabled          BOOLEAN NOT NULL DEFAULT true,
  config_version   TEXT,                   -- content hash of last applying sync
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE skynet.monitoring_checks IS
  'Issue #682: monitoring checks declared as versioned config and synced by lib/monitoring-as-code.ts';

CREATE INDEX IF NOT EXISTS idx_monitoring_checks_enabled
  ON skynet.monitoring_checks (enabled);
