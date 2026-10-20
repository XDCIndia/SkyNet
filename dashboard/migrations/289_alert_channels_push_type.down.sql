-- Fails if push channels exist; delete them first.
ALTER TABLE skynet.alert_channels DROP CONSTRAINT IF EXISTS alert_channels_channel_type_check;
ALTER TABLE skynet.alert_channels
  ADD CONSTRAINT alert_channels_channel_type_check
  CHECK (channel_type IN ('telegram', 'email', 'webhook', 'slack', 'discord', 'pagerduty', 'opsgenie', 'oncall_schedule'));
