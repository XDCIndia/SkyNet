-- Rollback for 152_event_annotations.up.sql
-- Drops the event annotations table created for issue #693.
-- The (network, occurred_at) index is dropped implicitly with it.

DROP TABLE IF EXISTS skynet.event_annotations;
