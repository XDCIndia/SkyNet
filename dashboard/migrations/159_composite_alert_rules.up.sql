-- Migration 159 — Composite & multi-condition alert rules (Issue #640)
--
-- Boolean monitors for the canonical alert engine
-- (dashboard/lib/alert-engine.ts). A rule with condition_type 'composite'
-- combines the sample-based leaf conditions (node_offline, peer_count,
-- disk_usage, cpu_usage, memory_usage, sync_behind) with AND/OR/NOT:
--
--   1. alert_rules.expression (JSONB) — the boolean tree:
--        leaf:  { "type": "cpu_usage", "threshold": 90 }
--        and/or:{ "op": "and", "conditions": [<expr>, ...] }
--        not:   { "op": "not", "condition": <expr> }
--   2. alert_rules.group_by (TEXT[]) — per-tag multi-alerts: breaching nodes
--      are grouped by the listed attributes ('tag', 'role',
--      'location_country', 'network', 'client_type') and the rule fires ONE
--      alert per group once at least threshold_value nodes in that group
--      breach the expression. Empty array (default) = per-node alerts.
--   3. alert_rules.for_duration_minutes — the breach must hold this long
--      before the alert may fire. Folded into the #668 pending/firing state
--      machine: the engine uses max(min_breach_minutes, for_duration_minutes)
--      as the minimum time-in-state.
--
-- The condition_type CHECK gains 'composite'. The list is the union of every
-- type added by migrations 103/113 plus 'composite' (113 inadvertently
-- dropped 'stale_client_version' from 103 — restored here).
--
-- Idempotent. Rollback: 159_composite_alert_rules.down.sql

-- 1–3. Composite rule columns ───────────────────────────────────────────────
ALTER TABLE skynet.alert_rules
  ADD COLUMN IF NOT EXISTS expression JSONB,
  ADD COLUMN IF NOT EXISTS group_by TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS for_duration_minutes INT NOT NULL DEFAULT 0;

COMMENT ON COLUMN skynet.alert_rules.expression IS
  '#640 composite rules: boolean AND/OR/NOT tree over sample-based leaf conditions; required when condition_type = composite';
COMMENT ON COLUMN skynet.alert_rules.group_by IS
  '#640 per-tag multi-alerts: group breaching nodes by these attributes (tag, role, location_country, network, client_type) and fire one alert per group; {} = per-node';
COMMENT ON COLUMN skynet.alert_rules.for_duration_minutes IS
  '#640 the breach must hold this long before firing; engine uses max(min_breach_minutes, for_duration_minutes)';

-- condition_type CHECK — add 'composite' ────────────────────────────────────
ALTER TABLE skynet.alert_rules
  DROP CONSTRAINT IF EXISTS alert_rules_condition_type_check;

ALTER TABLE skynet.alert_rules
  ADD CONSTRAINT alert_rules_condition_type_check
  CHECK (condition_type::text = ANY (ARRAY[
    'node_offline', 'sync_behind', 'disk_usage', 'peer_count',
    'cpu_usage', 'memory_usage', 'stale_client_version',
    'sync_stall', 'block_divergence', 'composite'
  ]));
