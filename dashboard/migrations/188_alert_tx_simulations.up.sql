-- Migration 187 (up): tx impact simulation attached to security alerts (issue #688).
--
-- When a transaction-bearing security alert fires (rule_type 'contract_event',
-- lib/contract-watches.ts → lib/alert-engine.ts fireContractEventAlert), the
-- simulation service (lib/tx-simulation.ts) replays the flagged transaction
-- against the parent-block state — debug_traceCall with the prestate tracer
-- (diff mode) when the node supports it, plain eth_call otherwise — and stores
-- a balance-change / state-diff preview here, attached to the alert payload.
-- The alert detail UI renders it; delivery is never blocked on simulation.
--
--   skynet.alert_tx_simulations — one row per simulation of one alert.
--   `result` is the machine-readable impact preview (balance changes, state
--   diff, revert reason, simulation method); `summary` is a rendered one-line
--   operator summary. `triggered_by` distinguishes automatic (on-fire)
--   simulations from manual re-runs via the API.

CREATE TABLE IF NOT EXISTS skynet.alert_tx_simulations (
  id BIGSERIAL PRIMARY KEY,
  alert_id BIGINT NOT NULL REFERENCES skynet.alerts(id) ON DELETE CASCADE,
  -- Transaction that was simulated (lowercase 0x form).
  tx_hash VARCHAR(66) NOT NULL,
  chain_id INTEGER NOT NULL DEFAULT 50,
  -- 'completed' = impact preview produced (see `result`); 'unavailable' =
  -- simulation not possible on the configured RPC (state pruned, method
  -- unsupported, tx not found); 'failed' = unexpected error (see `error`).
  -- 'unavailable'/'failed' rows are kept so the degradation is auditable and
  -- the UI shows a clear status instead of an error.
  status VARCHAR(12) NOT NULL DEFAULT 'completed'
    CHECK (status IN ('completed', 'unavailable', 'failed')),
  -- Machine-readable impact preview:
  --   { from, to, valueWei, blockNumber, simulatedAtBlock, method,
  --     execution: 'success' | 'reverted', revertReason?,
  --     balanceChanges: [{address, beforeWei, afterWei, deltaWei}],
  --     stateDiff: [{address, field, before, after}] }
  result JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Rendered one-line operator summary for list views / notifications.
  summary TEXT NOT NULL DEFAULT '',
  -- Wall-clock time the simulation took; the documented budget is 8 s and
  -- delivery never waits on it (fire-and-forget from the alert engine).
  duration_ms INTEGER,
  -- 'auto' = simulated when the alert fired; 'manual' = via the API.
  triggered_by VARCHAR(10) NOT NULL DEFAULT 'auto'
    CHECK (triggered_by IN ('auto', 'manual')),
  -- Failure/degradation detail when status <> 'completed'.
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_alert_tx_simulations_alert
  ON skynet.alert_tx_simulations (alert_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_alert_tx_simulations_tx
  ON skynet.alert_tx_simulations (tx_hash);

-- Grant permissions to the gateway role if it exists.
-- The role is present in production but not in local dev — skip silently if missing.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'gateway') THEN
    GRANT ALL ON skynet.alert_tx_simulations TO gateway;
  END IF;
END
$$;
