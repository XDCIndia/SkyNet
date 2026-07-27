-- Rollback for migration 196 — Monitoring-as-code (Issue #682)

DROP TABLE IF EXISTS skynet.monitoring_checks;

DROP INDEX IF EXISTS skynet.idx_alert_rules_config_slug;

ALTER TABLE skynet.alert_rules
  DROP COLUMN IF EXISTS config_slug,
  DROP COLUMN IF EXISTS config_version;
