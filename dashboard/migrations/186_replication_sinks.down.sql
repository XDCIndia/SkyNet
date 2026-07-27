-- Migration 182 (down): roll back data replication sinks + bulk historical
-- exports (Issue #697). Export files already written under EXPORTS_DIR (and
-- objects already delivered to external sinks) are intentionally left in
-- place — only the metadata tables are dropped.

DROP TABLE IF EXISTS skynet.export_snapshots;
DROP TABLE IF EXISTS skynet.replication_sinks;
