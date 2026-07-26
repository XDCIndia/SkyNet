-- Migration 132 down
ALTER TABLE skynet.incidents
  DROP COLUMN IF EXISTS last_seen;
