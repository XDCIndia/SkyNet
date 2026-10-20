-- 279: alert_rules.condition_type CHECK = union of every type the code can write.
-- 240, 256 and 260 each rewrote this constraint with a different subset
-- (256 dropped 240's consensus types; 260 dropped 256's reorg/chain-watch
-- types). Runs last so the final constraint matches lib/alert-engine.ts,
-- the rules API enum and monitoring-as-code. NOT VALID + VALIDATE keeps the
-- lock short on a populated table.
ALTER TABLE skynet.alert_rules DROP CONSTRAINT IF EXISTS alert_rules_condition_type_check;
ALTER TABLE skynet.alert_rules
  ADD CONSTRAINT alert_rules_condition_type_check CHECK (condition_type IN (
    'block_divergence',
    'bridge_invariant',
    'chain_tip_stale',
    'clock_skew',
    'composite',
    'contract_event',
    'cpu_usage',
    'disk_usage',
    'dormancy_wake',
    'exchange_reserve',
    'gap_block_streak',
    'memory_usage',
    'missed_seal_rate',
    'missed_seal_streak',
    'multisig_stale_tx',
    'node_offline',
    'peer_count',
    'penalty_applied',
    'privileged_op',
    'quorum_margin',
    'reorg_depth',
    'reward_shortfall',
    'round_timeout_rate',
    'signer_inactive',
    'slashing_risk',
    'stale_client_version',
    'stall_risk',
    'sync_behind',
    'sync_stall',
    'treasury_config_drift',
    'treasury_outflow',
    'upgrade_countdown',
    'watchlist_event',
    'whale_flow'
  )) NOT VALID;
ALTER TABLE skynet.alert_rules VALIDATE CONSTRAINT alert_rules_condition_type_check;
