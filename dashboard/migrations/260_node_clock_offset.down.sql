-- Rollback for 260_node_clock_offset.up.sql

DELETE FROM skynet.alert_rules WHERE condition_type = 'clock_skew';

ALTER TABLE skynet.alert_rules
  DROP CONSTRAINT IF EXISTS alert_rules_condition_type_check;

ALTER TABLE skynet.alert_rules
  ADD CONSTRAINT alert_rules_condition_type_check
  CHECK (condition_type::text = ANY (ARRAY[
    'node_offline', 'sync_behind', 'disk_usage', 'peer_count',
    'cpu_usage', 'memory_usage', 'stale_client_version',
    'sync_stall', 'block_divergence', 'composite',
    'penalty_applied', 'round_timeout_rate', 'quorum_margin',
    'gap_block_streak', 'chain_tip_stale',
    'missed_seal_rate', 'missed_seal_streak'
  ]));

ALTER TABLE skynet.node_metrics DROP COLUMN IF EXISTS clock_offset_ms;
