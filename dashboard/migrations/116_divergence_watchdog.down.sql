-- Migration 116 (down): Divergence watchdog visibility support (Epic #474)
--
-- Drops only what 116 added on top of migration 006. The
-- block_divergence_events table itself is retained: it is owned by
-- migration 006 and may hold detector history.

DROP INDEX IF EXISTS skynet.idx_divergence_unresolved;

ALTER TABLE skynet.block_divergence_events
  DROP COLUMN IF EXISTS resolved_at;
