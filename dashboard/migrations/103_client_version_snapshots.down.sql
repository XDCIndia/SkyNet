-- Migration 103 (down): revert client version adoption tracker (issue #490).
--
-- Restores the original alert_rules.condition_type CHECK (rules of the new
-- 'stale_client_version' type are deleted first — they cannot survive the
-- old constraint) and drops the snapshots table with its trend data.
--
-- #795: this intentionally does NOT drop the name/description/condition_type/
-- threshold_value/duration_minutes/severity/updated_at columns or restore the
-- type/condition/channels NOT NULLs added in the paired up.sql. Those are the
-- base "rich rule" shape that 113/149/159 (later in the ledger) also depend
-- on, and that production has carried for years. Rolling them back here
-- while 113+ remain applied would break those migrations' own invariants —
-- roll back in descending id order, past 113/149/159 first, if the rich-rule
-- shape itself needs to go.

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
