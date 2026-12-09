-- 306: active PQ probe results per chain layer (rpc_tls first). One row per target per run, written by pq-probe-worker.ts.
-- `result` holds the classified outcome only (group, protocol, certificate key type, scope): never a host name or IP.
-- Rows older than 7 days are deleted by the worker after each run.
CREATE TABLE IF NOT EXISTS skynet.pq_probe_results (
  id BIGSERIAL PRIMARY KEY,
  chain_id BIGINT NOT NULL,
  layer TEXT NOT NULL CHECK (layer IN ('rpc_tls')),
  region TEXT NOT NULL DEFAULT 'default',
  target_label TEXT NOT NULL,
  probed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ok BOOLEAN NOT NULL,
  result JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_pq_probe_results_chain_layer_time ON skynet.pq_probe_results (chain_id, layer, probed_at DESC);
