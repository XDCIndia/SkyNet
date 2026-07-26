-- Migration 168 (up): developer activity snapshots (issue #757).
--
-- Daily rollup of GitHub developer activity across the XDC organization repos:
-- commits and distinct active developers per day, ingested by
-- /api/cron/developer-activity from the GitHub REST API. The public dashboard
-- analytics page renders historical trends from this table. One row per day
-- (upsert on snapshot_day) so a repeated cron call the same day just
-- refreshes values.

CREATE TABLE IF NOT EXISTS skynet.developer_activity_snapshots (
  id BIGSERIAL PRIMARY KEY,
  snapshot_day DATE NOT NULL,
  snapshot_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  org VARCHAR(100) NOT NULL,
  commits INT NOT NULL DEFAULT 0,
  active_developers INT NOT NULL DEFAULT 0,
  repos_tracked INT NOT NULL DEFAULT 0,
  repos_active INT NOT NULL DEFAULT 0,
  UNIQUE (snapshot_day)
);

CREATE INDEX IF NOT EXISTS idx_developer_activity_snapshots_day
  ON skynet.developer_activity_snapshots (snapshot_day DESC);
