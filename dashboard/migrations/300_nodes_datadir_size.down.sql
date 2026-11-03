-- 300 rollback: intentionally a no-op. The columns are nullable and v_stats_nodes
-- (which has 7 dependent views) references them; dropping would need a cascade
-- rebuild. Disable the collector (ENABLE_CHAINDATA_COLLECTOR=false) instead.
SELECT 1;
