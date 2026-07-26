-- Migration 125 (up): close the last_heartbeat schema drift on skynet.nodes.
--
-- Issue #353 — the alert engine (lib/alert-engine.ts, getLatestSamples)
-- selects n.last_heartbeat. Databases bootstrapped from
-- lib/db/schema-skynet.sql never got the column: that file's defensive ALTER
-- block (mirroring migration 025) adds last_seen but omitted last_heartbeat.
-- Every engine run then fails with:
--
--   error: column n.last_heartbeat does not exist
--
-- The error is non-retryable (SQLSTATE 42703), so it counts against the
-- shared database circuit breaker; repeated engine runs trip it open for
-- ~30s and block unrelated API queries (system-wide 500s).
--
-- Migration 025 adds this column idempotently on the numbered path, but a
-- baselined/bootstrap database may never replay 025. Safe to re-run.

ALTER TABLE skynet.nodes
  ADD COLUMN IF NOT EXISTS last_heartbeat TIMESTAMPTZ;

-- Backfill from last_seen: every heartbeat writer sets both to NOW(), so
-- last_seen is the best available heartbeat signal for pre-existing rows.
UPDATE skynet.nodes
   SET last_heartbeat = last_seen
 WHERE last_heartbeat IS NULL
   AND last_seen IS NOT NULL;
