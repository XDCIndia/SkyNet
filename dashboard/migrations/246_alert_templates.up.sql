-- 246: operator-editable alert message templates (#1166).
--
-- One row per channel (rule_id NULL) or per (channel, rule) override. Absent
-- row = built-in text. Bodies are capped at 2000 chars (also enforced by the
-- API, which additionally rejects unknown placeholders).

CREATE TABLE IF NOT EXISTS skynet.alert_templates (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  channel_id    UUID NOT NULL REFERENCES skynet.alert_channels(id) ON DELETE CASCADE,
  rule_id       INTEGER REFERENCES skynet.alert_rules(id) ON DELETE CASCADE,
  firing_body   TEXT NOT NULL CHECK (char_length(firing_body) <= 2000),
  resolved_body TEXT NOT NULL CHECK (char_length(resolved_body) <= 2000),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_alert_templates_channel
  ON skynet.alert_templates (channel_id) WHERE rule_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_alert_templates_channel_rule
  ON skynet.alert_templates (channel_id, rule_id) WHERE rule_id IS NOT NULL;
