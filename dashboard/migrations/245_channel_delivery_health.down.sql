ALTER TABLE skynet.webhook_deliveries DROP COLUMN IF EXISTS subscription_id;

ALTER TABLE skynet.event_subscriptions
  DROP COLUMN IF EXISTS paused_at,
  DROP COLUMN IF EXISTS last_failure_at,
  DROP COLUMN IF EXISTS last_error,
  DROP COLUMN IF EXISTS consecutive_failures;

ALTER TABLE skynet.alert_channels
  DROP COLUMN IF EXISTS paused_at,
  DROP COLUMN IF EXISTS last_failure_at,
  DROP COLUMN IF EXISTS last_error,
  DROP COLUMN IF EXISTS consecutive_failures;
