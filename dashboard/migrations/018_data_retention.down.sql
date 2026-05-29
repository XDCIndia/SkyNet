-- Migration 018: Data Retention Policy — rollback
-- Drops the cleanup function and maintenance_log table.
-- NOTE: rows deleted by the initial purge in the up migration cannot be
-- recovered; this rollback only removes the schema objects.

DROP FUNCTION IF EXISTS skynet.cleanup_old_metrics();
DROP TABLE IF EXISTS skynet.maintenance_log;
