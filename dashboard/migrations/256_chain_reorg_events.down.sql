DELETE FROM skynet.alert_rules WHERE condition_type = 'reorg_depth';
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
    'whale_flow', 'dormancy_wake'
  ]));
DROP TABLE IF EXISTS skynet.chain_reorg_events;
