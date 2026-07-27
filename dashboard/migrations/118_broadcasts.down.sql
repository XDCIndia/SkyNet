-- Migration 118 (down): drop the broadcasts table.

DROP TABLE IF EXISTS skynet.broadcasts;

-- No skynet.migrations row to delete (#787): the up migration no longer
-- self-registers there; the runner owns the ledger in schema_migrations
-- and removes its own row on rollback (lib/db/migrate.ts).
