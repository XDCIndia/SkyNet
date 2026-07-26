-- Rollback for 038_alert_engine_consolidation.up.sql (Issue #498)

-- Remove seeded default fleet rules (only the exact seeded rows)
DELETE FROM skynet.alert_rules
WHERE node_id IS NULL
  AND name IN ('Node offline', 'Sync stall', 'Peer drop', 'Disk usage', 'Block divergence')
  AND condition_type IN ('node_offline', 'sync_stall', 'peer_count', 'disk_usage', 'block_divergence');

-- Restore original condition_type CHECK (without the legacy types)
ALTER TABLE skynet.alert_rules
  DROP CONSTRAINT IF EXISTS alert_rules_condition_type_check;

ALTER TABLE skynet.alert_rules
  ADD CONSTRAINT alert_rules_condition_type_check
  CHECK (condition_type::text = ANY (ARRAY[
    'node_offline', 'sync_behind', 'disk_usage', 'peer_count',
    'cpu_usage', 'memory_usage'
  ]));

-- Drop per-rule cooldown columns
ALTER TABLE skynet.alert_rules
  DROP COLUMN IF EXISTS cooldown_minutes,
  DROP COLUMN IF EXISTS last_triggered_at;

-- Restore full-time uniqueness on alerts.fingerprint.
-- NOTE: fails (by design) if duplicate fingerprints exist among historical
-- rows; clean those up manually before rolling back in that case.
DROP INDEX IF EXISTS skynet.idx_alerts_fingerprint_active;

ALTER TABLE skynet.alerts
  DROP CONSTRAINT IF EXISTS alerts_fingerprint_key;

ALTER TABLE skynet.alerts
  ADD CONSTRAINT alerts_fingerprint_key UNIQUE (fingerprint);
