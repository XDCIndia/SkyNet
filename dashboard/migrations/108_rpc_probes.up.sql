-- Migration 108: Synthetic RPC Probes
-- Issue #491 — Multi-region synthetic RPC probing (Chainstack-style).
--
-- Stores the results of periodic synthetic probes against public XDC RPC
-- endpoints. Each row is one probe attempt from one region against one
-- endpoint: wall-clock latency, success flag, error text (if any) and the
-- block height reported by the endpoint.
--
-- Designed for multiple probe regions (region column); the initial runner
-- executes from a single region ('local' or RPC_PROBE_REGION).
--
-- TimescaleDB: when the extension is installed the table is converted to a
-- hypertable per migrations/021_timescaledb.up.sql conventions; on plain
-- Postgres it remains a regular table with plain indexes.

CREATE TABLE IF NOT EXISTS skynet.rpc_probe_results (
  id           BIGSERIAL PRIMARY KEY,
  ts           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  region       TEXT        NOT NULL,
  endpoint_url TEXT        NOT NULL,
  method       TEXT        NOT NULL,
  latency_ms   INTEGER,
  ok           BOOLEAN     NOT NULL,
  error        TEXT,
  block_number BIGINT
);

CREATE INDEX IF NOT EXISTS idx_rpc_probe_results_endpoint_ts
  ON skynet.rpc_probe_results (endpoint_url, ts DESC);

CREATE INDEX IF NOT EXISTS idx_rpc_probe_results_ts
  ON skynet.rpc_probe_results (ts DESC);

-- TimescaleDB hypertable (no-op when the extension is not installed)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'timescaledb') THEN
    PERFORM create_hypertable('skynet.rpc_probe_results', 'ts', if_not_exists => TRUE, migrate_data => TRUE);
  ELSE
    RAISE NOTICE '108_rpc_probes: TimescaleDB not installed — rpc_probe_results remains a regular table.';
  END IF;
END $$;
