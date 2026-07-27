-- Issue #809 (D-02, P0): /api/v1/health reported "ok" purely from a SELECT,
-- so a broken write path (full WAL disk, read-only tablespace, a revoked
-- INSERT/UPDATE grant, forced read-only mode ahead of xid wraparound, a
-- read-replica promoted by mistake, ...) never surfaced. Reads kept
-- succeeding while every real mutation (heartbeat upserts, alert firing,
-- node registration) started failing, and the beacon load balancers /
-- UptimeRobot / the dead-man's-switch / scripts/deploy.sh's deploy gate all
-- trust kept saying green.
--
-- skynet.health_probe is a dedicated single-row table the write probe
-- updates in place (see lib/health.ts checkDatabaseWrite()). Deliberately
-- NOT a BEGIN/INSERT/ROLLBACK pattern and NOT a write into a business
-- table: this is a real, committed, idempotent UPDATE-in-place on one row
-- that never grows, so it is safe to poll at whatever interval monitors
-- use and leaves no rows behind to clean up. IF NOT EXISTS makes this a
-- no-op if already applied (duplicate-migration-id incidents #778 #774
-- #228 are why that matters here).
CREATE TABLE IF NOT EXISTS skynet.health_probe (
  id          SMALLINT PRIMARY KEY,
  checked_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  probe_count BIGINT NOT NULL DEFAULT 0
);

COMMENT ON TABLE skynet.health_probe IS 'Single-row table (id=1) updated in place by the /api/v1/health write probe (#809/D-02) to prove the DB write path — not the business schema, never grows.';

-- Seed the one row the probe writes to. ON CONFLICT DO NOTHING keeps this
-- idempotent alongside CREATE TABLE IF NOT EXISTS.
INSERT INTO skynet.health_probe (id, checked_at, probe_count)
VALUES (1, NOW(), 0)
ON CONFLICT (id) DO NOTHING;
