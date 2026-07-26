-- Rollback for migration 149 — Alert flapping detection and hysteresis (#668)
--
-- Drops the condition-state table and the per-rule hysteresis knobs. The
-- alert engine degrades gracefully while these are absent (it falls back to
-- fire-immediately / resolve-immediately behavior), so rollback is safe.

DROP TABLE IF EXISTS skynet.alert_condition_states;

ALTER TABLE skynet.alert_rules
  DROP COLUMN IF EXISTS restore_threshold_value,
  DROP COLUMN IF EXISTS min_breach_minutes;
