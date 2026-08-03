-- 228: create skynet.alert_rule_channels (#1042).
--
-- Junction table for alert_rules <-> alert_channels. Defined only in
-- lib/db/alerts-schema.sql, a directory the migration runner never scans
-- (MIGRATIONS_DIR is top-level migrations/) -- so this CREATE TABLE has
-- never run against the live database.
--
-- Verdict: CREATE. Reader: app/api/v1/alerts/rules/route.ts GET does
-- `LEFT JOIN skynet.alert_rule_channels arc ON ar.id = arc.rule_id`.
-- Writers: the same file's POST/PUT handlers INSERT into it when
-- channelIds is supplied, and PUT/DELETE remove rows on update/delete.
-- app/api/v1/alerts/channels/route.ts DELETE also removes rows here when a
-- channel is deleted. All four call sites are reachable, authenticated
-- route handlers, not dead code.
--
-- Column types must match the LIVE columns, not lib/db/alerts-schema.sql's
-- draft (which predates the numbered migrations and was itself never run):
--   * skynet.alert_rules.id is INTEGER (SERIAL) -- see migrations/002 and
--     migrations/134_alerts_rule_id_integer.up.sql, which had to correct a
--     mismatched UUID column elsewhere for the same reason.
--   * skynet.alert_channels.id is UUID -- see migrations/102, which
--     recreates it defensively as UUID because "fresh databases may not
--     have the table at all".
CREATE TABLE IF NOT EXISTS skynet.alert_rule_channels (
  rule_id    INTEGER NOT NULL REFERENCES skynet.alert_rules(id) ON DELETE CASCADE,
  channel_id UUID    NOT NULL REFERENCES skynet.alert_channels(id) ON DELETE CASCADE,
  PRIMARY KEY (rule_id, channel_id)
);

CREATE INDEX IF NOT EXISTS idx_alert_rule_channels_channel
  ON skynet.alert_rule_channels (channel_id);
