-- Migration 111 (down): drop the protocol-upgrade descriptor table.

DROP TRIGGER IF EXISTS update_protocol_upgrades_updated_at ON skynet.protocol_upgrades;
DROP TABLE IF EXISTS skynet.protocol_upgrades;

-- No skynet.migrations row to delete (#787): the up migration no longer
-- self-registers there; the runner owns the ledger in schema_migrations
-- and removes its own row on rollback (lib/db/migrate.ts).
