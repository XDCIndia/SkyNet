-- Migration 134: Align alerts.rule_id type with alert_rules.id
-- alert_rules.id is INTEGER (SERIAL), but alerts.rule_id was created as UUID,
-- causing "operator does not exist: uuid = integer" on JOINs.
-- All existing rows have NULL rule_id, so the cast is lossless.
ALTER TABLE skynet.alerts
  ALTER COLUMN rule_id DROP DEFAULT,
  ALTER COLUMN rule_id TYPE INTEGER USING rule_id::text::integer;
