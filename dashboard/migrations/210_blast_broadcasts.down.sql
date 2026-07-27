-- Migration 209 (down): drop blast broadcast delivery tracking (#499).

DROP TABLE IF EXISTS skynet.broadcast_deliveries;

ALTER TABLE skynet.broadcasts
  DROP COLUMN IF EXISTS sent_at;

DELETE FROM skynet.migrations WHERE name = '209_blast_broadcasts';
