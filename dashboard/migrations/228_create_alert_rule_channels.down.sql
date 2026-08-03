-- Reverse of 228. Drops the alert_rules <-> alert_channels junction table.
--
-- Destructive: any existing rule/channel links are lost. The parent
-- alert_rules and alert_channels rows are untouched.
DROP INDEX IF EXISTS skynet.idx_alert_rule_channels_channel;
DROP TABLE IF EXISTS skynet.alert_rule_channels;
