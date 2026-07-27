-- Migration 174 (up): outbound event subscriptions
--
-- Issue #755: user-defined webhook subscriptions with filters (Notify-style).
-- Each row is one subscription: a target webhook URL, the set of event types
-- it listens to (exact types, "ns.*" wildcards, or "*"), and optional filters
-- (severities / chainIds / nodeIds). Matching events are delivered as
-- HMAC-SHA256-signed webhooks through the durable retry queue
-- (skynet.webhook_deliveries, migration 141) — retries, backoff, delivery log,
-- and replay are inherited from there.

CREATE TABLE IF NOT EXISTS skynet.event_subscriptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(100) NOT NULL,
  -- Delivery target. Validated against the SSRF guard at write time
  -- (lib/public-host.ts webhookUrlValidationError).
  url TEXT NOT NULL,
  -- HMAC-SHA256 signing secret. Needed in plaintext to sign each delivery
  -- (same convention as alert_channels.config.secret); it is masked in every
  -- API read and never copied into webhook_deliveries.
  secret TEXT,
  -- Event type patterns: exact ("alert.fired"), namespace wildcard
  -- ("alert.*"), or "*" for everything.
  event_types TEXT[] NOT NULL,
  -- AND-ed filter dimensions (severities / chainIds / nodeIds); an absent or
  -- empty dimension matches everything.
  filters JSONB NOT NULL DEFAULT '{}'::jsonb,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Last time an event matched this subscription (observability for "is my
  -- subscription doing anything?").
  last_matched_at TIMESTAMPTZ
);

-- Publisher lookup: active subscriptions to evaluate per event.
CREATE INDEX IF NOT EXISTS idx_event_subscriptions_active
  ON skynet.event_subscriptions (is_active)
  WHERE is_active;

-- Grant permissions to the gateway role if it exists.
-- The role is present in production but not in local dev — skip silently if missing.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'gateway') THEN
    GRANT ALL ON skynet.event_subscriptions TO gateway;
  END IF;
END
$$;
