-- 300: per-node datadir (chaindata) size, written by the SkyNet-side collector
-- (services/chaindata-collector.ts). Ethstats does not report disk usage, so
-- nodes cannot push it. Separate from db_chaindata_size (heartbeat, chaindata
-- subdir only): this is the whole datadir, as `du -sb` sees it.
ALTER TABLE skynet.nodes
  ADD COLUMN IF NOT EXISTS datadir_bytes       BIGINT,
  ADD COLUMN IF NOT EXISTS datadir_measured_at TIMESTAMPTZ;

-- Expose both from v_stats_nodes (appended last: CREATE OR REPLACE VIEW only
-- allows adding columns at the end). Body otherwise identical to 298.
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
    datadir_measured_at
   FROM ( SELECT n.name,
            n.chain_id,
            n.network,
            COALESCE(NULLIF((n.node_ip)::text, ''::text), host(n.ipv4)) AS node_ip,
            n.coinbase,
            n.client_type,
            n.client_version,
            NULLIF(COALESCE(lm.block_height, n.block_height), 0) AS block_height,
            COALESCE(lm.block_hash, n.block_hash) AS block_hash,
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
            n.datadir_measured_at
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
