-- Issue #728: Snapshot freshness watchdog for official XDC snapshot endpoints
-- Creates skynet.snapshot_watchdog, the table the SnapshotWatchdog background
-- job (lib/snapshot-watchdog.ts) and the /api/v1/snapshots endpoint use to
-- track freshness/size of the official mainnet and Apothem snapshot files.
-- One row per monitored endpoint (upserted by endpoint name).
CREATE TABLE IF NOT EXISTS skynet.snapshot_watchdog (
  endpoint            TEXT PRIMARY KEY,
  url                 TEXT NOT NULL,
  reachable           BOOLEAN,
  last_modified_at    TIMESTAMPTZ,
  size_bytes          BIGINT,
  previous_size_bytes BIGINT,
  status              TEXT NOT NULL DEFAULT 'unknown',
  checked_at          TIMESTAMPTZ,
  last_error          TEXT,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE skynet.snapshot_watchdog IS 'Freshness state of official XDC snapshot downloads; polled by the SnapshotWatchdog job (#728)';
