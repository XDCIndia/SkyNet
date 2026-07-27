-- Migration 210 (down): drop blast broadcast delivery tracking (#499).
-- Reverts the table and column added by the up migration. The ledger row is
-- owned and removed by the runner (see #787), not by this script.

DROP TABLE IF EXISTS skynet.broadcast_deliveries;

ALTER TABLE skynet.broadcasts
  DROP COLUMN IF EXISTS sent_at;

-- No skynet.migrations row to delete (#787): the up migration no longer
-- self-registers there; the runner owns the ledger in schema_migrations
-- and removes its own row on rollback (lib/db/migrate.ts).
