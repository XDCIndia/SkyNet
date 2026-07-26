-- Migration 102 (up): on-call alert channels + severity routing + escalation policies
--
-- Issue #497: PagerDuty/OpsGenie/Slack/Discord alert channel drivers, severity-based
-- channel routing, and repeat-if-unacknowledged escalation chains.
--
-- 1) skynet.alert_channels.channel_type was constrained to telegram/email/webhook
--    (lib/db/alerts-schema.sql, lib/db/schema.sql). Widen it for the four new
--    drivers and add a per-channel min_severity gate (info < warning < critical).
-- 2) skynet.alert_escalations holds the table-driven routing/escalation policy:
--    which channel types a severity routes to, how long an alert may sit
--    unacknowledged before re-notification, the repeat interval, and a hard cap
--    on escalation attempts (so a permanently-unacked alert can't page forever).
-- 3) skynet.alerts gains escalated_at / escalation_count bookkeeping for the
--    sweep in lib/alert-escalation.ts. acknowledged_at / acknowledged_by already
--    exist (006_p1_features.up.sql).

-- ── 1) alert_channels: new types + severity gate ────────────────────────────

-- Fresh databases may not have the table at all (it historically came from a
-- schema dump, not the migration sequence) — create it if missing.
CREATE TABLE IF NOT EXISTS skynet.alert_channels (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(100) NOT NULL,
  channel_type VARCHAR(20) NOT NULL,
  config JSONB NOT NULL DEFAULT '{}',
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE skynet.alert_channels
  DROP CONSTRAINT IF EXISTS alert_channels_channel_type_check;

ALTER TABLE skynet.alert_channels
  ADD CONSTRAINT alert_channels_channel_type_check
  CHECK (channel_type IN ('telegram', 'email', 'webhook', 'slack', 'discord', 'pagerduty', 'opsgenie'));

ALTER TABLE skynet.alert_channels
  ADD COLUMN IF NOT EXISTS min_severity VARCHAR(10) NOT NULL DEFAULT 'info';

ALTER TABLE skynet.alert_channels
  DROP CONSTRAINT IF EXISTS alert_channels_min_severity_check;

ALTER TABLE skynet.alert_channels
  ADD CONSTRAINT alert_channels_min_severity_check
  CHECK (min_severity IN ('critical', 'warning', 'info'));

-- ── 2) Table-driven escalation policy ───────────────────────────────────────

CREATE TABLE IF NOT EXISTS skynet.alert_escalations (
  id SERIAL PRIMARY KEY,
  severity VARCHAR(10) NOT NULL UNIQUE CHECK (severity IN ('critical', 'warning', 'info')),
  -- Channel types this severity routes to. Empty array = no delivery for the
  -- severity. Channels additionally filter themselves via min_severity.
  channel_types TEXT[] NOT NULL DEFAULT '{}',
  -- Minutes an alert of this severity may stay unacknowledged before the
  -- escalation sweep re-notifies (ALERTS.md: critical auto-escalates after 5).
  escalate_after_minutes INT NOT NULL DEFAULT 5,
  -- Minimum minutes between repeat notifications while still unacknowledged.
  repeat_minutes INT NOT NULL DEFAULT 30,
  -- Hard cap on escalation deliveries per alert.
  max_escalations INT NOT NULL DEFAULT 5,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Defaults implement the ALERTS.md routing matrix. All existing channel types
-- stay eligible for critical/warning so current telegram-only deployments see
-- no behaviour change until an operator narrows the policy.
INSERT INTO skynet.alert_escalations
  (severity, channel_types, escalate_after_minutes, repeat_minutes, max_escalations)
VALUES
  ('critical', ARRAY['pagerduty','opsgenie','slack','discord','telegram','webhook'], 5, 15, 8),
  ('warning',  ARRAY['slack','discord','telegram','webhook','email'], 60, 240, 2),
  ('info',     ARRAY[]::text[], 0, 0, 0)
ON CONFLICT (severity) DO NOTHING;

-- ── 3) Escalation bookkeeping on alerts ─────────────────────────────────────

ALTER TABLE skynet.alerts
  ADD COLUMN IF NOT EXISTS escalated_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS escalation_count INT NOT NULL DEFAULT 0;

-- Partial index for the sweep query: active, unacknowledged alerts by severity.
CREATE INDEX IF NOT EXISTS idx_alerts_unacked_escalation
  ON skynet.alerts (severity, triggered_at)
  WHERE status = 'active' AND acknowledged_at IS NULL;

-- Grant permissions to the gateway role if it exists.
-- The role is present in production but not in local dev — skip silently if missing.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'gateway') THEN
    GRANT ALL ON skynet.alert_escalations TO gateway;
    GRANT USAGE, SELECT ON SEQUENCE skynet.alert_escalations_id_seq TO gateway;
  END IF;
END
$$;
