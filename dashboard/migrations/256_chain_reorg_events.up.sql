-- 256: chain reorg event log (#1144) + 'reorg_depth' alert condition type.
CREATE TABLE IF NOT EXISTS skynet.chain_reorg_events (
  id             BIGSERIAL PRIMARY KEY,
  chain_id       INTEGER NOT NULL,
  detected_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  depth          INTEGER NOT NULL CHECK (depth >= 1),
  fork_block     BIGINT NOT NULL,
  old_head_hash  TEXT,
  new_head_hash  TEXT,
  dropped_hashes JSONB NOT NULL DEFAULT '[]'::jsonb,
  node_ids       JSONB NOT NULL DEFAULT '[]'::jsonb,
  source         TEXT NOT NULL CHECK (source IN ('indexer', 'divergence'))
);

CREATE INDEX IF NOT EXISTS idx_chain_reorg_events_chain_time
  ON skynet.chain_reorg_events (chain_id, detected_at DESC);

-- Union of the migration-159 list and every type the engine already evaluates.
ALTER TABLE skynet.alert_rules DROP CONSTRAINT IF EXISTS alert_rules_condition_type_check;
ALTER TABLE skynet.alert_rules
  ADD CONSTRAINT alert_rules_condition_type_check
  CHECK (condition_type::text = ANY (ARRAY[
    'node_offline', 'sync_behind', 'disk_usage', 'peer_count',
    'cpu_usage', 'memory_usage', 'stale_client_version',
    'sync_stall', 'block_divergence', 'composite',
    'stall_risk', 'contract_event', 'bridge_invariant', 'privileged_op',
    'reward_shortfall', 'slashing_risk', 'multisig_stale_tx', 'signer_inactive',
    'treasury_config_drift', 'treasury_outflow', 'exchange_reserve',
    'whale_flow', 'dormancy_wake', 'reorg_depth'
  ]));
