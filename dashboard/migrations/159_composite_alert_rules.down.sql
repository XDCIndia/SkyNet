-- Rollback for 159_composite_alert_rules.up.sql (Issue #640)

-- Composite rules cannot survive without the 'composite' CHECK value —
-- delete them first.
DELETE FROM skynet.alert_rules WHERE condition_type = 'composite';

-- Restore the pre-156 condition_type CHECK (the 103/113 union minus
-- 'composite').
ALTER TABLE skynet.alert_rules
  DROP CONSTRAINT IF EXISTS alert_rules_condition_type_check;

ALTER TABLE skynet.alert_rules
  ADD CONSTRAINT alert_rules_condition_type_check
  CHECK (condition_type::text = ANY (ARRAY[
    'node_offline', 'sync_behind', 'disk_usage', 'peer_count',
    'cpu_usage', 'memory_usage', 'stale_client_version',
    'sync_stall', 'block_divergence'
  ]));

-- Drop the composite rule columns
ALTER TABLE skynet.alert_rules
  DROP COLUMN IF EXISTS expression,
  DROP COLUMN IF EXISTS group_by,
  DROP COLUMN IF EXISTS for_duration_minutes;
