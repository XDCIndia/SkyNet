-- 280: sampled block-import timings parsed from client logs by the agent (#1174).
-- Optional heartbeat field block_perf; old agents never write rows.
CREATE TABLE IF NOT EXISTS skynet.node_exec_metrics (
  id           BIGSERIAL PRIMARY KEY,
  node_id      UUID NOT NULL REFERENCES skynet.nodes(id) ON DELETE CASCADE,
  ts           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  client       TEXT NOT NULL,
  block_number BIGINT,
  exec_ms      DOUBLE PRECISION,
  mgas_per_sec DOUBLE PRECISION
);

CREATE INDEX IF NOT EXISTS idx_node_exec_metrics_node_ts ON skynet.node_exec_metrics (node_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_node_exec_metrics_ts ON skynet.node_exec_metrics (ts DESC);
