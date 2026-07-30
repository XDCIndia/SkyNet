-- node_metrics stream-split, phase 1: partial indexes only.
-- NO new column, NO backfill, NO row moved. Purely additive DDL.
--
-- Context (#886): skynet.node_metrics is two streams sharing one schema —
-- a per-block "chain event" stream (ethstats-ingest.ts, ~4.7M rows/day,
-- disk_percent/cpu_percent/memory_percent always NULL) and a "host
-- telemetry" stream (collector.ts + both heartbeat routes + nodes/metrics
-- route, a few hundred rows/hour, disk/cpu/memory populated). The
-- discriminator used here — and in the matching application-code change —
-- is derived from EXISTING columns:
--
--   chain event  :=  disk_percent IS NULL AND cpu_percent IS NULL AND memory_percent IS NULL
--   host telemetry := disk_percent IS NOT NULL OR cpu_percent IS NOT NULL OR memory_percent IS NOT NULL
--
-- This is intentionally NOT a new `source` column in this phase: adding one
-- would need every writer touched in the same change and a decision on how
-- to backfill ~12.3M historical rows. The derived predicate works today
-- (verified below) because no node_id currently writes both streams; see
-- the PR body for the follow-up "source" column proposal and its tradeoffs.
--
-- CONFIRMED against lib/db/migrate.ts (lines ~280-296): the runner wraps
-- every migration's .up.sql in a single `BEGIN; ...; COMMIT` on one client.
-- CREATE INDEX CONCURRENTLY cannot run inside a transaction block at all —
-- Postgres rejects it outright ("CREATE INDEX CONCURRENTLY cannot run
-- inside a transaction block"). So this file, as written below (no
-- CONCURRENTLY), IS runner-compatible and will take a normal exclusive lock
-- on skynet.node_metrics for the duration of each CREATE INDEX.
--
-- Measured on a throwaway clone of production (12.4M rows, same shape,
-- restored 2026-07-30): CREATE INDEX idx_node_metrics_host_telemetry took
-- 1.52s; idx_node_metrics_chain_event took 6.98s. No concurrent write load
-- on the clone, so treat these as a floor, not a ceiling, for production —
-- apply in a low-traffic window regardless. If a fully non-blocking build is
-- required, use the CONCURRENTLY variant below instead, applied by hand
-- OUTSIDE the migration runner (each statement is its own implicit
-- transaction when run directly via psql, not wrapped by the runner):
--
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_node_metrics_host_telemetry
--     ON skynet.node_metrics (node_id, collected_at DESC)
--     WHERE disk_percent IS NOT NULL OR cpu_percent IS NOT NULL OR memory_percent IS NOT NULL;
--   CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_node_metrics_chain_event
--     ON skynet.node_metrics (collected_at DESC)
--     WHERE disk_percent IS NULL AND cpu_percent IS NULL AND memory_percent IS NULL;
--
-- If applying by hand this way, still record the migration id in
-- schema_migrations manually (see lib/db/migrate.ts's ledger insert) so the
-- runner's "pending" list stays accurate and a later `npm run db:migrate`
-- doesn't try to run it again non-concurrently.

CREATE INDEX IF NOT EXISTS idx_node_metrics_host_telemetry
  ON skynet.node_metrics (node_id, collected_at DESC)
  WHERE disk_percent IS NOT NULL OR cpu_percent IS NOT NULL OR memory_percent IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_node_metrics_chain_event
  ON skynet.node_metrics (collected_at DESC)
  WHERE disk_percent IS NULL AND cpu_percent IS NULL AND memory_percent IS NULL;
