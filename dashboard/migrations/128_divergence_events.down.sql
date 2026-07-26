-- Rollback for 128_divergence_events.up.sql
-- Drops the divergence events table created for issue #367.
-- Table indexes and the unique constraint are dropped implicitly with it.

DROP TABLE IF EXISTS skynet.divergence_events;
