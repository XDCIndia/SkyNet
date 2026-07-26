-- Migration 038 — Alert pipeline consolidation (Issue #498, incorporates #452)
--
-- One canonical alert engine (dashboard/lib/alert-engine.ts) reads rules from
-- skynet.alert_rules and dedups firings by a single fingerprint per
-- (rule, condition, node). This migration:
--
--   1. Extends the alert_rules condition_type CHECK with the legacy engine's
--      rule types (sync_stall, block_divergence) so seeded defaults cover the
--      old env-var-threshold behavior.
--   2. Adds cooldown_minutes / last_triggered_at to alert_rules (the old
--      engines each tracked their own cooldown; now it's one column).
--   3. Fixes the #452 dedup key: skynet.alerts.fingerprint was UNIQUE across
--      all time, so a resolved firing could never refire (or, pre-constraint,
--      duplicated pages). Replace it with a partial unique index on ACTIVE
--      alerts only — one active alert per fingerprint, history preserved.
--   4. Seeds the default fleet rules (previously env-var thresholds in the
--      deleted lib/alert-trigger-engine.ts) when no equivalent rule exists.
--
-- Idempotent. Rollback: 038_alert_engine_consolidation.down.sql

-- 1. Extend condition_type CHECK ────────────────────────────────────────────
ALTER TABLE skynet.alert_rules
  DROP CONSTRAINT IF EXISTS alert_rules_condition_type_check;

ALTER TABLE skynet.alert_rules
  ADD CONSTRAINT alert_rules_condition_type_check
  CHECK (condition_type::text = ANY (ARRAY[
    'node_offline', 'sync_behind', 'disk_usage', 'peer_count',
    'cpu_usage', 'memory_usage', 'sync_stall', 'block_divergence'
  ]));

-- 2. Per-rule cooldown columns ──────────────────────────────────────────────
ALTER TABLE skynet.alert_rules
  ADD COLUMN IF NOT EXISTS cooldown_minutes INT NOT NULL DEFAULT 30,
  ADD COLUMN IF NOT EXISTS last_triggered_at TIMESTAMPTZ;

-- 3. #452 dedup key: one ACTIVE alert per fingerprint ──────────────────────
-- Legacy variants: unique constraint alerts_fingerprint_key (live DB) and/or
-- partial unique index idx_alerts_fingerprint (migration 006). Drop both,
-- then enforce uniqueness only among active alerts.
ALTER TABLE skynet.alerts
  DROP CONSTRAINT IF EXISTS alerts_fingerprint_key;

DROP INDEX IF EXISTS skynet.idx_alerts_fingerprint;

CREATE UNIQUE INDEX IF NOT EXISTS idx_alerts_fingerprint_active
  ON skynet.alerts (fingerprint)
  WHERE status = 'active' AND fingerprint IS NOT NULL;

-- 4. Seed default fleet rules (env-var thresholds from the deleted engine) ──
INSERT INTO skynet.alert_rules
  (name, description, node_id, condition_type, threshold_value, duration_minutes, severity, is_active, cooldown_minutes)
SELECT 'Node offline', 'No heartbeat received for 5+ minutes', NULL, 'node_offline', 5, 5, 'critical', true, 30
WHERE NOT EXISTS (
  SELECT 1 FROM skynet.alert_rules WHERE condition_type = 'node_offline' AND node_id IS NULL
);

INSERT INTO skynet.alert_rules
  (name, description, node_id, condition_type, threshold_value, duration_minutes, severity, is_active, cooldown_minutes)
SELECT 'Sync stall', 'Block height unchanged for 10+ minutes', NULL, 'sync_stall', 10, 5, 'warning', true, 30
WHERE NOT EXISTS (
  SELECT 1 FROM skynet.alert_rules WHERE condition_type = 'sync_stall' AND node_id IS NULL
);

INSERT INTO skynet.alert_rules
  (name, description, node_id, condition_type, threshold_value, duration_minutes, severity, is_active, cooldown_minutes)
SELECT 'Peer drop', 'Peer count dropped below 2', NULL, 'peer_count', 2, 5, 'warning', true, 30
WHERE NOT EXISTS (
  SELECT 1 FROM skynet.alert_rules WHERE condition_type = 'peer_count' AND node_id IS NULL
);

INSERT INTO skynet.alert_rules
  (name, description, node_id, condition_type, threshold_value, duration_minutes, severity, is_active, cooldown_minutes)
SELECT 'Disk usage', 'Disk usage above 85%', NULL, 'disk_usage', 85, 5, 'warning', true, 60
WHERE NOT EXISTS (
  SELECT 1 FROM skynet.alert_rules WHERE condition_type = 'disk_usage' AND node_id IS NULL
);

INSERT INTO skynet.alert_rules
  (name, description, node_id, condition_type, threshold_value, duration_minutes, severity, is_active, cooldown_minutes)
SELECT 'Block divergence', 'Nodes disagree on block hash at the same height', NULL, 'block_divergence', 1, 5, 'critical', true, 30
WHERE NOT EXISTS (
  SELECT 1 FROM skynet.alert_rules WHERE condition_type = 'block_divergence' AND node_id IS NULL
);
