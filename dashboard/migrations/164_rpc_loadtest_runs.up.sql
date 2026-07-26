-- Migration 164 (up): RPC load-test run results (Issue #754).
--
-- skynet.rpc_loadtest_runs stores one row per ingested load-test run from
-- the benchmark harness (scripts/rpc-loadtest.mjs or any runner emitting a
-- "rpc-loadtest-result/v1" payload to POST /api/v1/network/loadtests).
-- Only aggregates are persisted — raw per-request sample streams stay in
-- the runner's result file. scenario_id + scenario_version + seed identify
-- the versioned, reproducible scenario (see docs/RPC-LOADTESTING.md), so
-- runs remain comparable across endpoints, clients and time.

CREATE TABLE IF NOT EXISTS skynet.rpc_loadtest_runs (
  id                BIGSERIAL PRIMARY KEY,
  scenario_id       TEXT NOT NULL,              -- e.g. 'read-heavy'
  scenario_version  INTEGER NOT NULL CHECK (scenario_version >= 1),
  seed              TEXT NOT NULL,              -- pinned PRNG seed
  endpoint_url      TEXT NOT NULL,
  region            TEXT NOT NULL DEFAULT 'local',
  started_at        TIMESTAMPTZ NOT NULL,
  duration_ms       INTEGER NOT NULL CHECK (duration_ms >= 0),
  total_requests    INTEGER NOT NULL CHECK (total_requests >= 1),
  concurrency       INTEGER NOT NULL CHECK (concurrency >= 1),
  ok_count          INTEGER NOT NULL CHECK (ok_count >= 0),
  error_count       INTEGER NOT NULL CHECK (error_count >= 0),
  throughput_rps    NUMERIC(12,2),
  latency_p50_ms    NUMERIC(12,2),
  latency_p95_ms    NUMERIC(12,2),
  latency_p99_ms    NUMERIC(12,2),
  summary           JSONB NOT NULL,             -- { overall, methods[] } aggregates
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rpc_loadtest_runs_scenario
  ON skynet.rpc_loadtest_runs (scenario_id, scenario_version, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_rpc_loadtest_runs_endpoint
  ON skynet.rpc_loadtest_runs (endpoint_url, started_at DESC);

COMMENT ON TABLE skynet.rpc_loadtest_runs IS 'Ingested RPC load-test run aggregates (#754); reproducible via scenario_id + scenario_version + pinned seed';
