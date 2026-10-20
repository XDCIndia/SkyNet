-- Migration 240 (up): consensus-event alert condition types (#1140, #1162, #1169).
--
-- Extends the skynet.alert_rules condition_type CHECK (last set by 159) with:
--   penalty_applied, round_timeout_rate, quorum_margin, gap_block_streak  (#1140)
--   chain_tip_stale                                                       (#1162)
--   missed_seal_rate, missed_seal_streak                                  (#1169)
-- The existing list is kept verbatim. Idempotent. Rollback: 240_*.down.sql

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
