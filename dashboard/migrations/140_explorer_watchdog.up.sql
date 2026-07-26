-- Issue #703: Explorer/indexer freshness watchdog (xdcscan, blocksscan)
-- Creates skynet.explorer_watchdog (latest state per explorer, upserted by
-- name) and skynet.explorer_watchdog_history (append-only probe history
-- behind the dashboard lag-over-time chart). Written by the
-- ExplorerWatchdog background job (lib/explorer-watchdog.ts) and read by
-- GET /api/v1/explorers.
CREATE TABLE IF NOT EXISTS skynet.explorer_watchdog (
  explorer       TEXT PRIMARY KEY,
  url            TEXT NOT NULL,
  reachable      BOOLEAN,
  latency_ms     INTEGER,
  latest_block   BIGINT,
  chain_tip      BIGINT,
  lag_blocks     BIGINT,
  status         TEXT NOT NULL DEFAULT 'unknown',
  checked_at     TIMESTAMPTZ,
  last_error     TEXT,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE skynet.explorer_watchdog IS 'Freshness/lag state of public XDC explorers; polled by the ExplorerWatchdog job (#703)';

CREATE TABLE IF NOT EXISTS skynet.explorer_watchdog_history (
  id           BIGSERIAL PRIMARY KEY,
  explorer     TEXT NOT NULL,
  reachable    BOOLEAN,
  latency_ms   INTEGER,
  latest_block BIGINT,
  chain_tip    BIGINT,
  lag_blocks   BIGINT,
  checked_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_explorer_watchdog_history_explorer_time
  ON skynet.explorer_watchdog_history (explorer, checked_at DESC);

COMMENT ON TABLE skynet.explorer_watchdog_history IS 'Per-probe explorer lag/latency samples behind the dashboard lag-over-time chart (#703)';
