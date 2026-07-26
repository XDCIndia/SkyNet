-- Migration 110 (down): drop the client-diversity snapshot table (issue #476).
-- The diversity API degrades to live-only data when the table is absent.

DROP INDEX IF EXISTS skynet.idx_client_diversity_snapshots_lookup;
DROP TABLE IF EXISTS skynet.client_diversity_snapshots;
