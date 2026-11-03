-- 303: v_stats_nodes block_height/block_hash were taken from the latest node_metrics
-- row, which ethstats samples only every ETHSTATS_METRICS_SAMPLE_MS (60s), so every
-- live node looked up to ~30 blocks behind. skynet.nodes.block_height is updated on
-- EVERY ethstats block event, so use whichever of the two is higher (the sampled row
-- is never newer than a node's own latest report, but heartbeat-agent metrics may be).
-- Body otherwise identical to 302.
CREATE OR REPLACE VIEW skynet.v_stats_nodes AS
 SELECT DISTINCT ON (chain_id, name) name,
    chain_id,
    network,
    node_ip,
    coinbase,
    client_type,
    client_version,
    block_height,
    block_hash,
    peer_count,
    pending_tx,
    gas_price,
    gas_used,
    gas_limit,
    rpc_latency_ms,
    is_syncing,
    is_active,
    mining,
    uptime_percent,
    last_committed_number,
    last_committed_round,
    last_committed_hash,
    propagation_ms,
    location_lat,
    location_lng,
    location_country,
    last_seen,
    tx_pool_queued,
    sync_mode,
    gc_mode,
    state_scheme,
    datadir_bytes,
    datadir_measured_at,
    db_chaindata_size,
    last_heartbeat,
    sync_percent,
    sync_start_block,
    sync_target_block
   FROM ( SELECT n.name,
            n.chain_id,
            n.network,
            COALESCE(NULLIF((n.node_ip)::text, ''::text), host(n.ipv4)) AS node_ip,
            n.coinbase,
            n.client_type,
            n.client_version,
            NULLIF(CASE WHEN lm.block_height IS NULL OR n.block_height >= lm.block_height THEN n.block_height ELSE lm.block_height END, 0) AS block_height,
            CASE WHEN lm.block_height IS NULL OR n.block_height >= lm.block_height THEN COALESCE(n.block_hash, lm.block_hash) ELSE lm.block_hash END AS block_hash,
            COALESCE(lm.peer_count, n.peer_count) AS peer_count,
            COALESCE(lm.tx_pool_pending, n.pending_tx) AS pending_tx,
            lm.gas_price,
            lm.gas_used,
            lm.gas_limit,
            lm.rpc_latency_ms,
            COALESCE(lm.is_syncing, n.is_syncing) AS is_syncing,
            (n.is_active AND (n.last_seen >= (now() - '00:05:00'::interval))) AS is_active,
            n.mining,
            n.uptime_percent,
            n.last_committed_number,
            n.last_committed_round,
            n.last_committed_hash,
                CASE
                    WHEN ((sb.first_seen_at IS NOT NULL) AND (lm.block_received_at IS NOT NULL) AND (n.last_seen >= (now() - '00:05:00'::interval))) THEN GREATEST((0)::numeric, (EXTRACT(epoch FROM (lm.block_received_at - sb.first_seen_at)) * (1000)::numeric))
                    ELSE NULL::numeric
                END AS propagation_ms,
            n.location_lat,
            n.location_lng,
            n.location_country,
            n.last_seen,
            lm.tx_pool_queued,
            n.sync_mode,
            n.gc_mode,
            n.state_scheme,
            n.datadir_bytes,
            n.datadir_measured_at,
            n.db_chaindata_size,
            n.last_heartbeat,
            n.sync_percent,
            n.sync_start_block,
            n.sync_target_block
           FROM ((skynet.nodes n
             LEFT JOIN LATERAL ( SELECT m.block_height,
                    m.block_hash,
                    m.peer_count,
                    m.tx_pool_pending,
                    m.gas_price,
                    m.gas_used,
                    m.gas_limit,
                    m.rpc_latency_ms,
                    m.is_syncing,
                    m.block_received_at,
                    m.tx_pool_queued
                   FROM skynet.node_metrics m
                  WHERE (m.node_id = n.id)
                  ORDER BY m.collected_at DESC
                 LIMIT 1) lm ON (true))
             LEFT JOIN skynet.stats_blocks sb ON (((sb.chain_id = n.chain_id) AND ((sb.hash)::text = (lm.block_hash)::text))))) dedup_base
  ORDER BY chain_id, name, (block_height IS NULL), block_height DESC NULLS LAST, last_seen DESC NULLS LAST;
