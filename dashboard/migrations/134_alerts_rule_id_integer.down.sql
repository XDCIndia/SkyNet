-- Migration 134 down
ALTER TABLE skynet.alerts
  ALTER COLUMN rule_id TYPE UUID USING rule_id::text::uuid;
