-- Migration 103 (down): revert client version adoption tracker (issue #490).
--
-- Restores the original alert_rules.condition_type CHECK (rules of the new
-- 'stale_client_version' type are deleted first — they cannot survive the
-- old constraint) and drops the snapshots table with its trend data.

DELETE FROM skynet.alert_rules WHERE condition_type = 'stale_client_version';

ALTER TABLE skynet.alert_rules
  DROP CONSTRAINT IF EXISTS alert_rules_condition_type_check;

ALTER TABLE skynet.alert_rules
  ADD CONSTRAINT alert_rules_condition_type_check
  CHECK (condition_type IN (
    'node_offline',
    'sync_behind',
    'disk_usage',
    'peer_count',
    'cpu_usage',
    'memory_usage'
  ));

DROP TABLE IF EXISTS skynet.client_version_snapshots;
