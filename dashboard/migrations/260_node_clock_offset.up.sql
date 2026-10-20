-- Migration 260 (up): node clock-skew detection (#1149).
--
-- 1. skynet.node_metrics.clock_offset_ms: node clock minus server receive time,
--    in milliseconds (positive = node clock ahead). NULL when unmeasured.
-- 2. alert_rules.condition_type CHECK (last set by 240) gains 'clock_skew'.
-- Idempotent. Rollback: 260_*.down.sql

ALTER TABLE skynet.node_metrics
  ADD COLUMN IF NOT EXISTS clock_offset_ms integer;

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
    'missed_seal_rate', 'missed_seal_streak',
    'clock_skew'
  ]));
