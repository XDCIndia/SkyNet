-- Issue #704: RPC capacity metering — CU weighting + consumer attribution.
--
-- Metered RPC calls are ingested via POST /api/v1/network/rpc-capacity and
-- persisted here. The CU charge is computed server-side from the method
-- weight table (lib/rpc-capacity.ts, DEFAULT_CU_WEIGHTS / RPC_CU_WEIGHTS) —
-- reporters never name their own price.
--
-- Aggregates (per-consumer attribution, per-method CU totals, burn rate vs
-- the RPC_CU_BUDGET_PER_HOUR budget) are computed on read from this table;
-- over-burn raises a deduped alert in skynet.alerts
-- (fingerprint 'rpc-capacity-burn-rate').

CREATE TABLE IF NOT EXISTS skynet.rpc_meter_events (
  id           BIGSERIAL PRIMARY KEY,
  ts           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  consumer     TEXT NOT NULL,           -- API-key id / integrator slug (attribution label)
  method       TEXT NOT NULL,           -- JSON-RPC method name
  cu           INTEGER NOT NULL,        -- compute units charged for this call
  ok           BOOLEAN NOT NULL DEFAULT TRUE,
  latency_ms   INTEGER,                 -- nullable: errors may have no meaningful latency
  endpoint_url TEXT                     -- upstream endpoint that served the call (nullable)
);

COMMENT ON TABLE skynet.rpc_meter_events IS 'Issue #704: metered RPC calls with server-side CU weighting and consumer attribution labels';

-- Window scans (GET aggregates + burn-rate evaluation).
CREATE INDEX IF NOT EXISTS idx_rpc_meter_events_ts
  ON skynet.rpc_meter_events (ts DESC);

-- Consumer attribution lookups.
CREATE INDEX IF NOT EXISTS idx_rpc_meter_events_consumer_ts
  ON skynet.rpc_meter_events (consumer, ts DESC);
