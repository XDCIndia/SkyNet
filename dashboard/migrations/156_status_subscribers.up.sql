-- Migration 156 (up): status page subscriber notifications
--
-- Issue #642: let the public subscribe to status-page transitions
-- (operational → degraded → outage → recovery) over the channels the alert
-- delivery layer already speaks (webhook + telegram).
--
-- Flow: POST /api/v1/status/subscribe creates a 'pending' row and sends a
-- single-use verification link to the target; GET /api/v1/status/verify
-- flips the row to 'active'; every notification carries an unsubscribe
-- capability link (POST /api/v1/status/unsubscribe). Pending rows that are
-- never verified expire (expires_at) and are purged by
-- purgeExpiredStatusSubscribers().

CREATE TABLE IF NOT EXISTS skynet.status_subscribers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Delivery channel, dispatched through lib/alert-delivery.ts.
  channel VARCHAR(10) NOT NULL CHECK (channel IN ('webhook', 'telegram')),
  -- webhook: HTTPS URL (SSRF-screened by lib/public-host.ts).
  -- telegram: chat_id (bot token comes from server env, never stored here).
  target TEXT NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'active', 'unsubscribed')),
  -- SHA-256 hex of the single-use verification token. The raw token is only
  -- ever sent to the subscriber's own channel — never stored (same "secrets
  -- stay out of the DB" rule as migration 141).
  verification_token_hash TEXT NOT NULL,
  -- SHA-256 hex of the long-lived unsubscribe capability token embedded in
  -- the verification message.
  unsubscribe_token_hash TEXT NOT NULL,
  verified_at TIMESTAMPTZ,
  unsubscribed_at TIMESTAMPTZ,
  -- Verification expiry: pending rows not verified by this time are purged.
  expires_at TIMESTAMPTZ NOT NULL,
  -- Consecutive delivery failures; the row auto-unsubscribes at the limit
  -- (lib/status-subscribers.ts MAX_DELIVERY_FAILURES) so dead endpoints
  -- expire instead of being retried forever.
  failure_count INT NOT NULL DEFAULT 0,
  last_notified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- One row per destination; re-subscribing refreshes tokens and re-pends.
  UNIQUE (channel, target)
);

-- Notification fan-out: all verified subscribers.
CREATE INDEX IF NOT EXISTS idx_status_subscribers_active
  ON skynet.status_subscribers (status)
  WHERE status = 'active';

-- Expiry sweep: stale pending rows.
CREATE INDEX IF NOT EXISTS idx_status_subscribers_pending_expiry
  ON skynet.status_subscribers (expires_at)
  WHERE status = 'pending';

-- Grant permissions to the gateway role if it exists.
-- The role is present in production but not in local dev — skip silently if missing.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'gateway') THEN
    GRANT ALL ON skynet.status_subscribers TO gateway;
  END IF;
END
$$;
