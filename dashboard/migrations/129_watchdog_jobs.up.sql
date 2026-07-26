-- Issue #375: Background Jobs — No Failure Monitoring / Silent Failures
-- Creates skynet.watchdog_jobs, the table the /api/v2/watchdog endpoint and
-- the background-job monitor (lib/job-monitor.ts) use for heartbeats. The
-- endpoint pre-dates this migration and silently returned an empty list when
-- the table was missing, so overdue background jobs were never detected.
CREATE TABLE IF NOT EXISTS skynet.watchdog_jobs (
  id                        BIGSERIAL PRIMARY KEY,
  name                      TEXT NOT NULL,
  description               TEXT,
  expected_interval_seconds INTEGER NOT NULL DEFAULT 300,
  last_run_at               TIMESTAMPTZ
);

-- The watchdog ping/heartbeat paths upsert ON CONFLICT (name).
CREATE UNIQUE INDEX IF NOT EXISTS idx_watchdog_jobs_name
  ON skynet.watchdog_jobs (name);

COMMENT ON TABLE skynet.watchdog_jobs IS 'Heartbeat registry for background/cron jobs; overdue jobs are flagged by /api/v2/watchdog';
