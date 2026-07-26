-- Migration 116: Divergence watchdog visibility support (Epic #474)
--
-- The BlockHashDivergenceDetector / DivergenceResolver jobs
-- (dashboard/services/background-jobs.ts) persist cross-client hash
-- mismatches to skynet.block_divergence_events and later mark them
-- resolved via resolved_at. Migration 006 created the table, but:
--   1. databases that never applied 006 have no table at all, and
--   2. 006 did not include the resolved_at column the resolver updates.
-- This migration is idempotent and safe to run on top of 006.

CREATE TABLE IF NOT EXISTS skynet.block_divergence_events (
  id            BIGSERIAL PRIMARY KEY,
  block_height  BIGINT       NOT NULL,
  node_a_id     UUID         NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  node_a_hash   TEXT         NOT NULL,
  node_b_id     UUID         NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  node_b_hash   TEXT         NOT NULL,
  detected_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  resolved_at   TIMESTAMPTZ
);

ALTER TABLE skynet.block_divergence_events
  ADD COLUMN IF NOT EXISTS resolved_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_divergence_block_height
  ON skynet.block_divergence_events (block_height DESC);

CREATE INDEX IF NOT EXISTS idx_divergence_detected_at
  ON skynet.block_divergence_events (detected_at DESC);

-- Partial index: the resolver and /api/v1/network/divergence both filter
-- on unresolved events.
CREATE INDEX IF NOT EXISTS idx_divergence_unresolved
  ON skynet.block_divergence_events (detected_at DESC)
  WHERE resolved_at IS NULL;
