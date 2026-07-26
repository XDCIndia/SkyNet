-- Migration 149 — Alert flapping detection and hysteresis (Issue #668)
--
-- The canonical alert engine (dashboard/lib/alert-engine.ts) fired as soon as
-- a condition crossed its threshold and resolved as soon as it crossed back —
-- a metric hovering around the threshold produced a fire/resolve storm.
-- This migration adds the two knobs and the state table the engine needs:
--
--   1. alert_rules.restore_threshold_value — hysteresis: once firing, the
--      alert only resolves when the value crosses this separate restore
--      threshold (e.g. alert at disk > 90%, resolve at disk <= 85%).
--      NULL means "same as threshold_value" (no dead band, legacy behavior).
--   2. alert_rules.min_breach_minutes — minimum time-in-state: a fresh breach
--      must hold continuously for this long before it may fire.
--      0 (default) preserves the legacy fire-immediately behavior.
--   3. skynet.alert_condition_states — per-fingerprint condition state
--      (pending/firing/ok) plus the flap counters. The engine counts
--      firing<->ok transitions inside a sliding window; when they exceed the
--      configured maximum it sets suppressed_until and stays quiet until the
--      condition has been stable for the suppression window.
--
-- Flap window/max/suppression durations are deployment-wide env vars
-- (ALERT_FLAP_WINDOW_MINUTES, ALERT_FLAP_MAX_TRANSITIONS,
-- ALERT_FLAP_SUPPRESS_MINUTES) — see docs/ALERTS.md.
--
-- Idempotent. Rollback: 149_alert_flapping_hysteresis.down.sql

-- 1 + 2. Per-rule hysteresis / minimum time-in-state knobs ──────────────────
ALTER TABLE skynet.alert_rules
  ADD COLUMN IF NOT EXISTS restore_threshold_value DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS min_breach_minutes INT NOT NULL DEFAULT 0;

COMMENT ON COLUMN skynet.alert_rules.restore_threshold_value IS
  '#668 hysteresis: firing alert resolves only when the value crosses this restore threshold; NULL = same as threshold_value';
COMMENT ON COLUMN skynet.alert_rules.min_breach_minutes IS
  '#668 minimum time-in-state: a breach must hold this long before the alert fires; 0 = fire immediately';

-- 3. Per-fingerprint condition state + flap tracking ────────────────────────
CREATE TABLE IF NOT EXISTS skynet.alert_condition_states (
  fingerprint            TEXT PRIMARY KEY,           -- rule:condition:node (see computeFingerprint)
  rule_id                TEXT NOT NULL,              -- alert_rules.id or synthetic id (bootstrap:*, bridge_watch:*)
  condition_type         TEXT NOT NULL,
  node_key               TEXT,                       -- fingerprint's node component (NULL for fleet groups)
  state                  TEXT NOT NULL DEFAULT 'pending'
                         CHECK (state IN ('pending', 'firing', 'ok')),
  first_breached_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  state_changed_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_value             DOUBLE PRECISION,
  flap_count             INT NOT NULL DEFAULT 0,     -- firing<->ok transitions inside the flap window
  flap_window_started_at TIMESTAMPTZ,
  suppressed_until       TIMESTAMPTZ,                -- flapping: engine stays quiet until this time
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_alert_condition_states_rule
  ON skynet.alert_condition_states (rule_id);

COMMENT ON TABLE skynet.alert_condition_states IS
  '#668 per-fingerprint alert condition state machine (pending/firing/ok) with flap counters; drives hysteresis, minimum time-in-state and flap suppression';
