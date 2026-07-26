-- Migration 141 (up): durable webhook delivery queue + delivery log
--
-- Issue #727: replace the single fire-and-forget webhook POST with a durable
-- retry queue. Every webhook alert delivery is persisted here before the first
-- attempt; failures are retried by the WebhookDeliveryQueue background job
-- with exponential backoff until delivered or the attempt budget is exhausted.
-- Rows are also the delivery log surfaced in the dashboard (Alerts →
-- Deliveries tab) and the basis for one-click replay
-- (POST /api/v1/alerts/webhooks/deliveries/:id/replay).

CREATE TABLE IF NOT EXISTS skynet.webhook_deliveries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Nullable: env-fallback channels (WEBHOOK_URL) and ad-hoc test deliveries
  -- have no alert_channels row. Not a hard FK so the log survives channel
  -- deletion and replay stays possible.
  channel_id UUID,
  url TEXT NOT NULL,
  -- Exact request body as sent. TEXT (not JSONB) on purpose: the HMAC
  -- signature is computed over these exact bytes and jsonb reorders object
  -- keys, which would invalidate the stored signature on re-serialization.
  payload TEXT NOT NULL,
  -- Pre-computed "sha256=<hex>" HMAC-SHA256 of payload, computed at enqueue
  -- time. The shared secret itself is NEVER stored in this table.
  signature TEXT,
  status VARCHAR(10) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts INT NOT NULL DEFAULT 0,
  max_attempts INT NOT NULL DEFAULT 8,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_attempt_at TIMESTAMPTZ,
  response_status INT,
  -- Truncated to 500 chars by the delivery worker.
  response_body TEXT,
  error TEXT,
  duration_ms INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at TIMESTAMPTZ
);

-- Sweeper lookup: due rows waiting for (re)delivery.
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due
  ON skynet.webhook_deliveries (next_attempt_at)
  WHERE status = 'pending';

-- Dashboard delivery log: newest first.
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_created
  ON skynet.webhook_deliveries (created_at DESC);

-- Grant permissions to the gateway role if it exists.
-- The role is present in production but not in local dev — skip silently if missing.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'gateway') THEN
    GRANT ALL ON skynet.webhook_deliveries TO gateway;
  END IF;
END
$$;
