-- Migration #219 (extended) — add denormalized rule_type column to skynet.alerts.
--
-- lib/alert-trigger-engine.ts SELECTs and INSERTs `alerts.rule_type` for
-- cooldown deduplication (so the same rule doesn't refire on the same
-- node within N minutes). The column was never created. The engine has
-- a try/catch fallback that drops rule_type on INSERT, but the SELECT
-- has no fallback — so every cooldown check 500s and floods the logs.
--
-- Adding the column unblocks the engine without a code refactor.
-- Idempotent.

ALTER TABLE skynet.alerts
  ADD COLUMN IF NOT EXISTS rule_type VARCHAR(50);

CREATE INDEX IF NOT EXISTS idx_alerts_rule_type_node
  ON skynet.alerts (rule_type, node_id, triggered_at DESC)
  WHERE rule_type IS NOT NULL;
