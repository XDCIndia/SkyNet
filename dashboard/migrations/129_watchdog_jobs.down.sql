-- Rollback for 129_watchdog_jobs.up.sql
-- Drops the watchdog heartbeat table created for issue #375.
-- The unique index is dropped implicitly with the table.

DROP TABLE IF EXISTS skynet.watchdog_jobs;
