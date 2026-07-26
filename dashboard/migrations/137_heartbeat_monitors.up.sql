-- Migration 137 (up): heartbeat / dead-man's-switch monitors (#694).
--
-- External operator cron jobs (backups, data retention, …) cannot be
-- observed by the in-process job monitor (lib/job-monitor.ts) because they
-- run outside the dashboard. This table backs the push endpoint
-- POST/GET /api/v1/heartbeat/:token: each monitor owns a secret token, the
-- cron job pings the URL on success, and the checker
-- (lib/heartbeat-monitors.ts, run by /api/cron/heartbeat-check and by the
-- authenticated list endpoint) raises a deduped alert when no ping arrives
-- within expected_interval_seconds + grace_seconds.
--
-- Tokens are stored as SHA-256 hashes only (same convention as
-- skynet.api_keys.key_hash, migration 121) so a database leak does not let
-- an attacker mask a dead job by forging pings.

CREATE TABLE IF NOT EXISTS skynet.heartbeat_monitors (
  id                        BIGSERIAL PRIMARY KEY,
  name                      TEXT NOT NULL,
  token_hash                VARCHAR(64) NOT NULL,
  description               TEXT,
  expected_interval_seconds INTEGER NOT NULL CHECK (expected_interval_seconds > 0),
  grace_seconds             INTEGER NOT NULL DEFAULT 300 CHECK (grace_seconds >= 0),
  last_ping_at              TIMESTAMPTZ,
  enabled                   BOOLEAN NOT NULL DEFAULT TRUE,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One monitor per job name; one token per monitor.
CREATE UNIQUE INDEX IF NOT EXISTS idx_heartbeat_monitors_name
  ON skynet.heartbeat_monitors (name);
CREATE UNIQUE INDEX IF NOT EXISTS idx_heartbeat_monitors_token_hash
  ON skynet.heartbeat_monitors (token_hash);

COMMENT ON TABLE skynet.heartbeat_monitors IS 'Dead-man''s-switch monitors for external cron jobs (#694); /api/v1/heartbeat/:token records pings, the checker alerts on missed pings';
