-- Migration 102 (down): revert on-call alert channels + escalation policies.
--
-- Restores the exact pre-102 state: alert_channels constrained to
-- telegram/email/webhook with no min_severity column, no alert_escalations
-- table, no escalation bookkeeping columns on skynet.alerts.
--
-- NOTE: restoring the original channel_type CHECK fails if channels of the new
-- types (slack/discord/pagerduty/opsgenie) still exist — delete or re-type them
-- before running this down migration.

DROP INDEX IF EXISTS skynet.idx_alerts_unacked_escalation;

ALTER TABLE skynet.alerts
  DROP COLUMN IF EXISTS escalated_at,
  DROP COLUMN IF EXISTS escalation_count;

DROP TABLE IF EXISTS skynet.alert_escalations;

ALTER TABLE skynet.alert_channels
  DROP CONSTRAINT IF EXISTS alert_channels_min_severity_check;

ALTER TABLE skynet.alert_channels
  DROP COLUMN IF EXISTS min_severity;

ALTER TABLE skynet.alert_channels
  DROP CONSTRAINT IF EXISTS alert_channels_channel_type_check;

ALTER TABLE skynet.alert_channels
  ADD CONSTRAINT alert_channels_channel_type_check
  CHECK (channel_type IN ('telegram', 'email', 'webhook'));
