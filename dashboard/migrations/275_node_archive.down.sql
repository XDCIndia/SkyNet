DROP TABLE IF EXISTS skynet.fleet_archive_settings;
DROP INDEX IF EXISTS skynet.idx_nodes_archived_at;
ALTER TABLE skynet.nodes DROP COLUMN IF EXISTS archived_at;
