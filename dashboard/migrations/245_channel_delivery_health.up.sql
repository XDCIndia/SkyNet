-- 245: delivery health for alert channels and event subscriptions (#1165).
--
-- A dead endpoint used to burn retries forever with nothing remembering the
-- failure across deliveries or restarts. These columns persist a
-- consecutive-failure counter, the last error, and an auto-pause marker
-- (paused_at) that delivery paths honour. A manual resume clears all four.
--
-- webhook_deliveries.subscription_id lets the retry worker attribute a final
-- failure to the event subscription it belongs to (channel deliveries already
-- carry channel_id).

ALTER TABLE skynet.alert_channels
  ADD COLUMN IF NOT EXISTS consecutive_failures INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_error TEXT,
  ADD COLUMN IF NOT EXISTS last_failure_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ;

ALTER TABLE skynet.event_subscriptions
  ADD COLUMN IF NOT EXISTS consecutive_failures INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_error TEXT,
  ADD COLUMN IF NOT EXISTS last_failure_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ;

ALTER TABLE skynet.webhook_deliveries
  ADD COLUMN IF NOT EXISTS subscription_id UUID;
