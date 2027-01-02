/**
 * Query layer for skynet.node_metrics (#1097) — the seam for the #886 split.
 * Readers build their SQL from here so a schema change is one edit, not ~90.
 * Pure string builders: no DB import, so ws-server.ts can use them too.
 */

/**
 * SQL predicate (safe to inline — no user input, no bind params) matching
 * rows written by a host-telemetry producer: collector.ts or either
 * heartbeat route. True whenever at least one of the three OS-resource
 * columns is populated; ethstats never sets any of them.
 *
 * Use this — not `disk_percent IS NOT NULL` alone — because a host sample
 * missing disk data (a transient collector error) but carrying cpu/memory
 * should still count as "the host-telemetry stream," not get bucketed with
 * chain events.
 */
export const HOST_TELEMETRY_SQL = `(disk_percent IS NOT NULL OR cpu_percent IS NOT NULL OR memory_percent IS NOT NULL)`;

const IDENT = /^[a-z_][a-z0-9_]*$/;

/**
 * Subquery: the newest node_metrics row per node inside a time window, one
 * LATERAL probe per node (rides idx_metrics_node_time). Output columns are
 * `node_id` plus `columns`. Equivalent to
 * `SELECT DISTINCT ON (node_id) ... WHERE collected_at > NOW() - window
 *  ORDER BY node_id, collected_at DESC`, except that rows with a NULL node_id
 * (column is nullable) are dropped — only use where the result is joined to
 * skynet.nodes anyway.
 *
 * `columns` and `windowMinutes` are interpolated, so both are validated.
 */
export function latestMetricsPerNodeSql(opts: { columns: string[]; windowMinutes: number }): string {
  const { columns, windowMinutes } = opts;
  if (!Number.isInteger(windowMinutes) || windowMinutes <= 0) throw new Error('windowMinutes must be a positive integer');
  if (!columns.length || !columns.every((c) => IDENT.test(c))) throw new Error('invalid column name');
  return `SELECT n.id AS node_id, ${columns.map((c) => `m.${c}`).join(', ')}
       FROM skynet.nodes n
       CROSS JOIN LATERAL (
         SELECT ${columns.join(', ')}
         FROM skynet.node_metrics
         WHERE node_id = n.id
           AND collected_at > NOW() - INTERVAL '${windowMinutes} minutes'
         ORDER BY collected_at DESC
         LIMIT 1
       ) m`;
}

// ---- app/api/v1 readers/writers (#1097 slice 2). SQL text moved verbatim. ----

export const V1_EPOCH_STATUS_BLOCKS_SQL = `
      SELECT block_height, collected_at, 
        LAG(block_height) OVER (ORDER BY collected_at) as prev_height,
        LAG(collected_at) OVER (ORDER BY collected_at) as prev_time
      FROM skynet.node_metrics
      WHERE block_height IS NOT NULL
      ORDER BY collected_at DESC
      LIMIT 10
    `;

export const V1_GAP_BLOCKS_BY_NODE_SQL = `
        SELECT
          block_height,
          consensus_epoch,
          consensus_round,
          block_producer,
          expected_block_producer,
          gap_block_detected,
          collected_at
        FROM skynet.node_metrics
        WHERE gap_block_detected = true
          AND collected_at > NOW() - ($2 || ' hours')::interval
        ORDER BY collected_at DESC
        LIMIT $1
      `;

export const V1_GAP_BLOCKS_SUMMARY_SQL = `
      SELECT COALESCE(MAX(block_height) - MIN(block_height) + 1, 0) as total
      FROM skynet.node_metrics
      WHERE block_height > 0
        AND collected_at > NOW() - ($1 || ' hours')::interval
        AND node_id IN (
          SELECT id FROM skynet.nodes WHERE chain_id = $2
        )
    `;

export const V1_CONSENSUS_HEALTH_LATEST_SQL = `
      SELECT COUNT(DISTINCT block_height) as total
      FROM skynet.node_metrics
      WHERE block_height IS NOT NULL
        AND collected_at > NOW() - INTERVAL '1 hour'
    `;

export const V1_CONSENSUS_HEALTH_RECENT_SQL = `
      SELECT
        COUNT(*) FILTER (WHERE qc_valid = true) as valid_qcs,
        COUNT(*) FILTER (WHERE qc_valid IS NOT NULL) as total_qcs
      FROM skynet.node_metrics
      WHERE collected_at > NOW() - INTERVAL '1 hour'
        AND qc_valid IS NOT NULL
    `;

export const V1_QC_STATS_FALLBACK_SQL = `
        SELECT
          block_height,
          qc_valid,
          qc_signatures,
          qc_threshold,
          collected_at
        FROM skynet.node_metrics
        WHERE block_height IS NOT NULL AND qc_valid IS NOT NULL
        ORDER BY collected_at DESC
        LIMIT 1
      `;

export const V1_ECONOMICS_AVG_GAS_PRICE_SQL = `SELECT AVG((metrics->>'gasPrice')::numeric)::float8 as "avgGasPriceGwei"
       FROM skynet.node_metrics
       WHERE collected_at > NOW() - $1::interval
         AND (metrics->>'gasPrice')::numeric > 0`;

export const V1_FLEET_OVERVIEW_MAX_HEIGHT_SQL = `SELECT COALESCE(MAX(block_height), 0) as max_height
       FROM skynet.node_metrics
       WHERE collected_at > NOW() - INTERVAL '5 minutes'`;

export const V1_GAS_ORACLE_SQL = `SELECT (metrics->>'gasPrice')::numeric AS gwei
       FROM skynet.node_metrics
       WHERE collected_at > NOW() - INTERVAL '10 minutes'
         AND (metrics->>'gasPrice')::numeric > 0
       ORDER BY collected_at DESC
       LIMIT 500`;

export const V1_GAS_PRICE_HISTORY_SQL = `
      SELECT 
        AVG(CASE WHEN collected_at > NOW() - INTERVAL '5 minutes' THEN (metrics->>'gasPrice')::numeric END) as recent_avg,
        AVG(CASE WHEN collected_at BETWEEN NOW() - INTERVAL '10 minutes' AND NOW() - INTERVAL '5 minutes' THEN (metrics->>'gasPrice')::numeric END) as previous_avg
      FROM skynet.node_metrics
      WHERE collected_at > NOW() - INTERVAL '10 minutes'
        AND (metrics->>'gasPrice')::numeric > 0
    `;

export const V1_GAS_PRICE_CURRENT_SQL = `
      SELECT 
        AVG((metrics->>'gasPrice')::numeric) as avg_gas_price,
        PERCENTILE_CONT(0.25) WITHIN GROUP (ORDER BY (metrics->>'gasPrice')::numeric) as safe_gas,
        PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY (metrics->>'gasPrice')::numeric) as avg_gas,
        PERCENTILE_CONT(0.75) WITHIN GROUP (ORDER BY (metrics->>'gasPrice')::numeric) as fast_gas,
        PERCENTILE_CONT(0.90) WITHIN GROUP (ORDER BY (metrics->>'gasPrice')::numeric) as fastest_gas,
        COUNT(*) as sample_size
      FROM skynet.node_metrics
      WHERE collected_at > NOW() - INTERVAL '10 minutes'
        AND (metrics->>'gasPrice')::numeric > 0
    `;

export const V1_CLEANUP_STORAGE_STATS_SQL = `
      SELECT
        (SELECT COUNT(*) FROM skynet.node_metrics) as total_metrics,
        (SELECT COUNT(*) FROM skynet.node_metrics WHERE collected_at < NOW() - INTERVAL '7 days') as stale_metrics,
        (SELECT pg_size_pretty(pg_total_relation_size('skynet.node_metrics'))) as metrics_size,
        (SELECT COUNT(*) FROM skynet.incidents) as total_incidents,
        (SELECT COUNT(*) FROM skynet.incidents WHERE status != 'active' AND detected_at < NOW() - INTERVAL '30 days') as stale_incidents,
        (SELECT MIN(collected_at) FROM skynet.node_metrics) as oldest_metric,
        (SELECT pg_database_size(current_database())) as db_size_bytes
    `;

export const V1_CLEANUP_VACUUM_ANALYZE_SQL = 'VACUUM ANALYZE skynet.node_metrics';

export const V1_CLEANUP_DELETE_STALE_SQL = `
      DELETE FROM skynet.node_metrics
      WHERE collected_at < NOW() - INTERVAL '7 days'
    `;

export const V1_CLEANUP_STALE_COUNT_SQL = `
        SELECT COUNT(*) as count FROM skynet.node_metrics
        WHERE collected_at < NOW() - INTERVAL '7 days'
      `;

export const V1_MASTERNODE_NODE_LATEST_METRICS_SQL = `
      SELECT
        n.id,
        n.name,
        n.host,
        n.role,
        n.is_active,
        n.ipv4,
        n.ipv6,
        n.os_info,
        n.client_type,
        n.node_type,
        n.updated_at as last_seen,
        m.block_height,
        m.sync_percent,
        m.peer_count,
        m.cpu_percent,
        m.memory_percent,
        m.disk_percent,
        m.disk_used_gb,
        m.disk_total_gb,
        m.tx_pool_pending,
        m.tx_pool_queued,
        m.gas_price,
        m.rpc_latency_ms,
        m.is_syncing,
        m.client_version,
        m.collected_at
      FROM skynet.nodes n
      LEFT JOIN LATERAL (
        SELECT *
        FROM skynet.node_metrics
        WHERE node_id = n.id
          AND collected_at > NOW() - INTERVAL '15 minutes'
        ORDER BY collected_at DESC
        LIMIT 1
      ) m ON true
      WHERE LOWER(n.coinbase) = $1
      ORDER BY n.id
      LIMIT 1
    `;

export const V1_BLOCK_COMPARISON_SQL = `
      SELECT DISTINCT ON (n.id)
        n.id AS node_id,
        n.name,
        n.client_type,
        m.block_height,
        m.block_hash,
        m.peer_count,
        m.sync_percent,
        m.cpu_percent,
        m.memory_percent,
        m.is_syncing,
        m.collected_at
      FROM skynet.nodes n
      JOIN skynet.node_metrics m ON m.node_id = n.id
      WHERE n.is_active = true
        AND m.block_height = $1
        AND m.block_hash IS NOT NULL
        AND m.collected_at > NOW() - INTERVAL '30 minutes'
      ORDER BY n.id, m.collected_at DESC
    `;

export const V1_NETWORK_DIVERGENCE_SQL = `
      SELECT DISTINCT ON (n.id)
        n.id           AS node_id,
        n.name         AS node_name,
        n.client_type  AS client_type,
        m.block_height AS block_height,
        m.block_hash   AS block_hash
      FROM skynet.nodes n
      JOIN skynet.node_metrics m ON m.node_id = n.id
      WHERE n.is_active = true
        AND m.block_hash IS NOT NULL
        AND m.collected_at > NOW() - INTERVAL '10 minutes'
      ORDER BY n.id, m.collected_at DESC
    `;

export const V1_FORK_STATUS_SPLIT_SQL = `
        SELECT DISTINCT ON (n.id)
          n.name,
          m.block_height AS "blockHeight",
          m.block_hash AS "blockHash",
          n.client_type AS "clientType"
        FROM skynet.nodes n
        JOIN skynet.node_metrics m ON m.node_id = n.id
        WHERE n.is_active = true
          AND m.block_hash IS NOT NULL
          AND m.collected_at > NOW() - INTERVAL '10 minutes'
        ORDER BY n.id, m.collected_at DESC
        LIMIT 10
      `;

export const V1_FORK_STATUS_NODES_SQL = `
      WITH recent_metrics AS (
        -- #201 — client_type lives on skynet.nodes, not skynet.node_metrics
        SELECT DISTINCT ON (n.id, m.block_height)
          n.id AS node_id,
          n.name,
          m.block_height,
          m.block_hash,
          n.client_type,
          m.collected_at
        FROM skynet.nodes n
        JOIN skynet.node_metrics m ON m.node_id = n.id
        WHERE n.is_active = true
          AND m.block_hash IS NOT NULL
          AND m.collected_at > NOW() - INTERVAL '10 minutes'
        ORDER BY n.id, m.block_height, m.collected_at DESC
      ),
      heights_with_multiple_clients AS (
        SELECT block_height
        FROM recent_metrics
        GROUP BY block_height
        HAVING COUNT(DISTINCT node_id) >= 2
      ),
      hash_groups AS (
        SELECT 
          rm.block_height,
          rm.block_hash,
          json_agg(
            json_build_object(
              'id', rm.node_id,
              'name', rm.name,
              'clientType', rm.client_type
            )
          ) AS clients
        FROM recent_metrics rm
        JOIN heights_with_multiple_clients h ON h.block_height = rm.block_height
        GROUP BY rm.block_height, rm.block_hash
      ),
      divergence_check AS (
        SELECT 
          block_height,
          COUNT(*) AS hash_count,
          json_agg(
            json_build_object(
              'blockHash', block_hash,
              'clients', clients
            )
          ) AS hash_groups
        FROM hash_groups
        GROUP BY block_height
        HAVING COUNT(*) > 1
        ORDER BY block_height DESC
        LIMIT 1
      )
      SELECT * FROM divergence_check
    `;

export const V1_NETWORK_HEALTH_LATEST_SQL = `
      WITH latest AS (
        SELECT DISTINCT ON (node_id)
          node_id,
          block_height,
          peer_count,
          sync_percent,
          rpc_latency_ms,
          cpu_percent,
          is_syncing
        FROM skynet.node_metrics
        WHERE collected_at > NOW() - INTERVAL '5 minutes'
        ORDER BY node_id, collected_at DESC
      )
      SELECT * FROM latest
    `;

export const V1_UPGRADES_LATEST_VERSIONS_SQL = `SELECT DISTINCT ON (node_id) node_id, client_version, protocol_version
     FROM skynet.node_metrics
     WHERE collected_at > NOW() - INTERVAL '15 minutes'
       AND (client_version IS NOT NULL OR protocol_version IS NOT NULL)
     ORDER BY node_id, collected_at DESC`;

export const V1_UPGRADES_BLOCK_SAMPLES_SQL = `SELECT block_height, collected_at
     FROM skynet.node_metrics
     WHERE block_height IS NOT NULL
     ORDER BY collected_at DESC
     LIMIT 10`;

export const V1_NODE_DB_CURRENT_SQL = `SELECT
         db_engine,
         db_total_size,
         db_chaindata_size,
         db_ancient_size,
         db_state_size,
         disk_total_gb,
         disk_used_gb,
         collected_at
       FROM skynet.node_metrics
       WHERE node_id = $1
         AND db_total_size IS NOT NULL
       ORDER BY collected_at DESC
       LIMIT 1`;

export const V1_NODE_DISK_SAMPLES_SQL = `SELECT disk_percent, collected_at
         FROM skynet.node_metrics
        WHERE node_id = $1
          AND collected_at >= $2
        ORDER BY collected_at ASC`;

export const V1_NODE_HEARTBEAT_BLOCK_HASH_SQL = `SELECT n2.id, n2.name, m.block_hash, n2.client_type
       FROM skynet.nodes n2
       JOIN LATERAL (
         SELECT block_hash
           FROM skynet.node_metrics
          WHERE node_id = n2.id
            AND block_height = $1
            AND block_hash IS NOT NULL
          ORDER BY collected_at DESC
          LIMIT 1
       ) m ON true
       WHERE n2.id != $2
         AND m.block_hash != $3
         AND n2.is_active = true
       LIMIT 1`;

export const V1_NODE_HEARTBEAT_BLOCK_HASH_JOIN_SQL = `SELECT n.rpc_url, n.block_height,
              (SELECT m.block_hash
                 FROM skynet.node_metrics m
                WHERE m.node_id = n.id
                  AND m.block_hash IS NOT NULL
                ORDER BY m.collected_at DESC
                LIMIT 1) AS block_hash
         FROM skynet.nodes n
        WHERE n.id = $1`;

export const V1_NODE_HEARTBEAT_LATEST_SQL = `SELECT block_height, peer_count, is_syncing, client_type, version, collected_at
       FROM skynet.node_metrics
       WHERE node_id = $1
       ORDER BY collected_at DESC
       LIMIT 1`;

export const V1_INSERT_HEARTBEAT_ID_SQL = `INSERT INTO skynet.node_metrics
         (node_id, block_height, block_hash, peer_count, is_syncing, client_type, client_version,
          cpu_percent, memory_percent, disk_percent, disk_used_gb, disk_total_gb,
          storage_type, os_type, os_release, os_arch, kernel_version, ipv4,
          security_score, security_issues,
          disk_read_bps, disk_write_bps, disk_iops, net_rx_bps, net_tx_bps,
          collected_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, NOW())`;

export const V1_NODE_RECENT_METRIC_SQL = `SELECT collected_at FROM skynet.node_metrics 
       WHERE node_id = $1 AND collected_at > NOW() - INTERVAL '5 minutes'
       ORDER BY collected_at DESC
       LIMIT 1`;

export const V1_STALL_RISK_RECENT_SQL = `SELECT node_id,
              (MAX(block_height) - MIN(block_height))
                / GREATEST(EXTRACT(EPOCH FROM (MAX(collected_at) - MIN(collected_at))) / 60, 1) AS rate
         FROM skynet.node_metrics
        WHERE collected_at > NOW() - INTERVAL '15 minutes'
          AND node_id <> $1
          AND block_height IS NOT NULL
        GROUP BY node_id
       HAVING COUNT(*) >= 2`;

export const V1_STALL_RISK_SAMPLES_SQL = `SELECT block_height, peer_count, collected_at
         FROM skynet.node_metrics
        WHERE node_id = $1
          AND collected_at > NOW() - ($2 || ' minutes')::interval
        ORDER BY collected_at ASC`;

export const V1_NODE_STATUS_CLIENT_HEIGHT_FALLBACK_SQL = `SELECT COALESCE(MAX(block_height), 0) as network_height
             FROM skynet.node_metrics
             WHERE collected_at > NOW() - INTERVAL '5 minutes'`;

export const V1_NODE_STATUS_CLIENT_HEIGHT_SQL = `SELECT COALESCE(MAX(block_height), 0) as network_height
             FROM skynet.node_metrics
             WHERE collected_at > NOW() - INTERVAL '5 minutes'
               AND chain_id = $1`;

export const V1_NODE_STATUS_HISTORY_SQL = `SELECT block_height, collected_at
       FROM skynet.node_metrics
       WHERE node_id = $1
       AND collected_at > NOW() - INTERVAL '15 minutes'
       ORDER BY collected_at DESC
       LIMIT 1000`;

export const V1_NODE_STATUS_LATEST_SQL = `SELECT 
        block_height, is_syncing, sync_percent, peer_count,
        tx_pool_pending, tx_pool_queued, gas_price, client_version,
        coinbase, cpu_percent, memory_percent, disk_percent,
        disk_used_gb, disk_total_gb, rpc_latency_ms, collected_at,
        ipv4, ipv6, os_type, os_release, os_arch, kernel_version,
        client_type, node_type, security_score, security_issues,
        chain_data_size, database_size, storage_type, storage_model,
        -- iops_estimate is legacy and never written by any ingestion path; the
        -- agent reports live IOPS into disk_iops (agent/main.go DiskIOPS ->
        -- heartbeat INSERT). Coalesce so the storage panel shows real data.
        COALESCE(iops_estimate, ROUND(disk_iops)::integer) AS iops_estimate,
        mount_point, mount_percent, sentries,
        consensus_epoch, consensus_round, consensus_v2, epoch_progress, chain_id,
        health_score, clock_offset_ms
       FROM skynet.node_metrics 
       WHERE node_id = $1 
       ORDER BY collected_at DESC 
       LIMIT 1`;

export const V1_NODE_TIMELINE_SQL = `SELECT collected_at, block_height, peer_count, cpu_percent, memory_percent, disk_percent
             FROM skynet.node_metrics
             WHERE node_id = $1 AND collected_at >= $2 AND collected_at <= $3
             ORDER BY collected_at DESC
             LIMIT $4`;

export const V1_DELETE_FOR_NODES_SQL = 'DELETE FROM skynet.node_metrics WHERE node_id = ANY($1::uuid[])';

export const V1_BULK_HEARTBEAT_LATEST_SQL = `
      SELECT disk_percent, cpu_percent, peer_count, client_type, client_version
      FROM skynet.node_metrics
      WHERE node_id = $1
      ORDER BY collected_at DESC
      LIMIT 1
    `;

export const V1_INSERT_BULK_HEARTBEAT_SQL = `INSERT INTO skynet.node_metrics (
           node_id, block_height, peer_count, is_syncing, sync_percent,
           cpu_percent, memory_percent, disk_percent, disk_used_gb, disk_total_gb,
           tx_pool_pending, tx_pool_queued, gas_price, rpc_latency_ms,
           client_type, client_version, node_type, coinbase,
           ipv4, os_type, os_release, os_arch, kernel_version,
           db_engine, db_total_size, db_chaindata_size, db_ancient_size, db_state_size,
           consensus_epoch, consensus_round, consensus_v2, epoch_progress, chain_id,
           health_score,
           disk_read_bps, disk_write_bps, disk_iops, net_rx_bps, net_tx_bps,
           clock_offset_ms,
           collected_at
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
           $11,$12,$13,$14,$15,$16,$17,$18,
           $19,$20,$21,$22,$23,
           $24,$25,$26,$27,$28,
           $29,$30,$31,$32,$33,
           $34,
           $35,$36,$37,$38,$39,
           $40,
           NOW()
         )`;

export const V1_INSERT_NODE_METRICS_SQL = `INSERT INTO skynet.node_metrics 
       (node_id, block_height, sync_percent, peer_count, 
        cpu_percent, memory_percent, disk_percent, disk_used_gb, disk_total_gb,
        tx_pool_pending, tx_pool_queued, gas_price, rpc_latency_ms,
        collected_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW())`;

export const V1_PEERS_HEALTHY_LATEST_SQL = `SELECT n.enode, n.ipv4, n.name, n.client_type,
                nm.peer_count, nm.block_height
         FROM skynet.nodes n
         LEFT JOIN LATERAL (
           SELECT peer_count, block_height FROM skynet.node_metrics
           WHERE node_id = n.id ORDER BY collected_at DESC LIMIT 1
         ) nm ON true
         WHERE n.is_active = true 
           AND n.enode IS NOT NULL AND n.enode != ''
           AND n.updated_at > NOW() - INTERVAL '10 minutes'`;

export const V1_UPGRADE_GATE_LATEST_SQL = `SELECT DISTINCT ON (m.node_id)
              m.node_id, m.block_height, m.peer_count, m.rpc_latency_ms,
              m.is_syncing, m.client_version, m.collected_at
       FROM skynet.node_metrics m
       WHERE m.node_id = ANY($1)
       ORDER BY m.node_id, m.collected_at DESC`;

export const V1_ANALYTICS_UPTIME_SQL = (bucketExpr: string, nodeFilter: string) => `
        SELECT 
          ${bucketExpr} as time,
          node_id as "nodeId",
          COUNT(*) FILTER (WHERE is_syncing = false AND collected_at > NOW() - INTERVAL '2 minutes')::float / NULLIF(COUNT(*), 0) * 100 as uptime_pct
        FROM skynet.node_metrics
        WHERE collected_at > NOW() - $1::interval
        ${nodeFilter}
        GROUP BY ${bucketExpr}, node_id
        ORDER BY time
      `;

export const V1_ANALYTICS_PEERS_SQL = (bucketExpr: string, nodeFilter: string) => `
        SELECT 
          ${bucketExpr} as time,
          node_id as "nodeId",
          ROUND(AVG(peer_count)::numeric, 2) as avg_peers,
          MIN(peer_count) as min_peers,
          MAX(peer_count) as max_peers
        FROM skynet.node_metrics
        WHERE collected_at > NOW() - $1::interval
        ${nodeFilter}
        GROUP BY ${bucketExpr}, node_id
        ORDER BY time
      `;

export const V1_ANALYTICS_BLOCKS_SQL = (bucketExpr: string, nodeFilter: string) => `
        SELECT 
          ${bucketExpr} as time,
          node_id as "nodeId",
          MIN(block_height) as min_block,
          MAX(block_height) as max_block,
          MAX(block_height) - MIN(block_height) as blocks_synced
        FROM skynet.node_metrics
        WHERE collected_at > NOW() - $1::interval
        ${nodeFilter}
        GROUP BY ${bucketExpr}, node_id
        ORDER BY time
      `;

export const V1_ANALYTICS_LATENCY_SQL = (bucketExpr: string, nodeFilter: string) => `
        SELECT 
          ${bucketExpr} as time,
          node_id as "nodeId",
          ROUND(AVG(rpc_latency_ms)::numeric, 2) as avg_latency,
          MIN(rpc_latency_ms) as min_latency,
          MAX(rpc_latency_ms) as max_latency
        FROM skynet.node_metrics
        WHERE collected_at > NOW() - $1::interval
        ${nodeFilter}
        GROUP BY ${bucketExpr}, node_id
        ORDER BY time
      `;

export const V1_ANALYTICS_CPU_SQL = (bucketExpr: string, nodeFilter: string) => `
        SELECT 
          ${bucketExpr} as time,
          node_id as "nodeId",
          ROUND(AVG(cpu_percent)::numeric, 2) as avg_cpu,
          MIN(cpu_percent) as min_cpu,
          MAX(cpu_percent) as max_cpu
        FROM skynet.node_metrics
        WHERE collected_at > NOW() - $1::interval AND cpu_percent IS NOT NULL
        ${nodeFilter}
        GROUP BY ${bucketExpr}, node_id
        ORDER BY time
      `;

export const V1_ANALYTICS_MEMORY_SQL = (bucketExpr: string, nodeFilter: string) => `
        SELECT 
          ${bucketExpr} as time,
          node_id as "nodeId",
          ROUND(AVG(memory_percent)::numeric, 2) as avg_memory,
          MIN(memory_percent) as min_memory,
          MAX(memory_percent) as max_memory
        FROM skynet.node_metrics
        WHERE collected_at > NOW() - $1::interval AND memory_percent IS NOT NULL
        ${nodeFilter}
        GROUP BY ${bucketExpr}, node_id
        ORDER BY time
      `;

export const V1_ANALYTICS_DISK_SQL = (bucketExpr: string, nodeFilter: string) => `
        SELECT 
          ${bucketExpr} as time,
          node_id as "nodeId",
          ROUND(AVG(disk_percent)::numeric, 2) as avg_disk,
          MIN(disk_percent) as min_disk,
          MAX(disk_percent) as max_disk
        FROM skynet.node_metrics
        WHERE collected_at > NOW() - $1::interval AND disk_percent IS NOT NULL
        ${nodeFilter}
        GROUP BY ${bucketExpr}, node_id
        ORDER BY time
      `;

export const V1_ANALYTICS_SUMMARY_SQL = (nodeFilter: string) => `
    SELECT 
      -- Per-node index probe: COUNT(DISTINCT node_id) sorted ~5M raw rows (3.4 s).
      (SELECT COUNT(*) FROM skynet.nodes n WHERE EXISTS (
        SELECT 1 FROM skynet.node_metrics m
        WHERE m.node_id = n.id AND m.collected_at > NOW() - $1::interval
        ${nodeFilter.replace('node_id', 'm.node_id')})) as node_count,
      MIN(collected_at) as earliest,
      MAX(collected_at) as latest,
      COUNT(*) as total_metrics
    FROM skynet.node_metrics
    WHERE collected_at > NOW() - $1::interval
    ${nodeFilter}
  `;

export const V1_NODE_METRICS_HISTORY_SQL = (intervalMinutes: number) => `
      SELECT 
        date_trunc('hour', collected_at) + 
          interval '${intervalMinutes} min' * 
          (extract(minute from collected_at)::int / ${intervalMinutes}) as timestamp,
        avg(block_height)::bigint as block_height,
        avg(peer_count)::int as peer_count,
        avg(cpu_percent)::numeric(5,2) as cpu_percent,
        avg(memory_percent)::numeric(5,2) as memory_percent,
        avg(disk_percent)::numeric(5,2) as disk_percent,
        avg(sync_percent)::numeric(5,2) as sync_percent,
        avg(rpc_latency_ms)::numeric(5,2) as rpc_latency_ms,
        avg(chain_data_size)::bigint as chain_data_size,
        avg(database_size)::bigint as database_size,
        avg(disk_read_bps)::numeric(14,2) as disk_read_bps,
        avg(disk_write_bps)::numeric(14,2) as disk_write_bps,
        avg(disk_iops)::numeric(10,2) as disk_iops,
        avg(net_rx_bps)::numeric(14,2) as net_rx_bps,
        avg(net_tx_bps)::numeric(14,2) as net_tx_bps
      FROM skynet.node_metrics
      WHERE node_id = $1
        AND collected_at >= $2
      GROUP BY 1
      ORDER BY 1 ASC
    `;

export const V1_NODE_ADVANCEMENT_SQL = (WINDOW: string) => `
      WITH filtered AS (
        SELECT nm.node_id, n.chain_id, nm.block_height, nm.collected_at
        FROM skynet.node_metrics nm
        JOIN skynet.nodes n ON n.id = nm.node_id
        WHERE n.chain_id = ANY($1::int[])
          AND nm.collected_at >= now() - interval '${WINDOW}'
          AND nm.block_height IS NOT NULL
          AND nm.block_height > 0
      ),
      first_sample AS (
        SELECT DISTINCT ON (node_id) node_id, chain_id, block_height AS first_height, collected_at AS first_ts
        FROM filtered
        ORDER BY node_id, collected_at ASC
      ),
      last_sample AS (
        SELECT DISTINCT ON (node_id) node_id, block_height AS last_height, collected_at AS last_ts
        FROM filtered
        ORDER BY node_id, collected_at DESC
      ),
      bucket_counts AS (
        SELECT node_id,
          COUNT(DISTINCT to_timestamp(floor(extract(epoch FROM collected_at) / $2) * $2)) AS bucket_count
        FROM filtered
        GROUP BY node_id
      )
      SELECT
        n.name,
        f.chain_id,
        (l.last_height - f.first_height) AS delta_blocks,
        EXTRACT(EPOCH FROM (l.last_ts - f.first_ts)) AS window_seconds,
        bc.bucket_count
      FROM first_sample f
      JOIN last_sample l ON l.node_id = f.node_id
      JOIN bucket_counts bc ON bc.node_id = f.node_id
      JOIN skynet.nodes n ON n.id = f.node_id
      `;

export const V1_ANALYTICS_BY_CLIENT_SQL = (bucketExpr: (col: string) => string) => `
    WITH node_bucket AS (
      -- Rolled-up (warm-tier) portion — bounded to skynet.node_metrics_hourly
      -- (910 rows in production, one row per node per hour) rather than raw
      -- node_metrics (5.4M+ rows). #804 trap: the rollup lags "now" by
      -- METRICS_ROLLUP_AFTER_HOURS, so it only covers up to the newest
      -- completed bucket — the raw branch below picks up everything newer.
      SELECT
        ${bucketExpr('h.bucket')} as time,
        h.node_id,
        h.avg_block_height as min_block,   -- approx: hourly rollup has no min_block_height (see route comment)
        h.max_block_height as max_block,   -- exact
        h.avg_peer_count,
        h.min_peer_count,                  -- exact
        h.avg_rpc_latency_ms,
        h.avg_disk_percent,
        h.sample_count
      FROM skynet.node_metrics_hourly h
      WHERE h.bucket > NOW() - $1::interval
        AND h.bucket <= COALESCE((SELECT MAX(bucket) FROM skynet.node_metrics_hourly), NOW() - $1::interval)

      UNION ALL

      -- Still-unrolled raw tail: only what's newer than the newest completed
      -- rollup bucket, pre-aggregated to one row per (bucket, node) so
      -- nothing downstream sorts raw per-sample rows.
      SELECT
        ${bucketExpr('nm.collected_at')} as time,
        nm.node_id,
        MIN(nm.block_height) as min_block,
        MAX(nm.block_height) as max_block,
        AVG(nm.peer_count) as avg_peer_count,
        MIN(nm.peer_count) as min_peer_count,
        AVG(nm.rpc_latency_ms) as avg_rpc_latency_ms,
        AVG(nm.disk_percent) as avg_disk_percent,
        COUNT(*) as sample_count
      FROM skynet.node_metrics nm
      WHERE nm.collected_at > NOW() - $1::interval
        AND nm.collected_at > COALESCE((SELECT MAX(bucket) FROM skynet.node_metrics_hourly), NOW() - $1::interval)
      GROUP BY 1, nm.node_id
    )
    SELECT
      nb.time as time,
      COALESCE(NULLIF(n.client_type, ''), 'unknown') as client_type,
      MIN(nb.min_block)::bigint as min_block,
      MAX(nb.max_block) as max_block,
      ROUND((SUM(nb.avg_peer_count * nb.sample_count) / NULLIF(SUM(nb.sample_count), 0))::numeric, 2) as avg_peers,
      MIN(nb.min_peer_count) as min_peers,
      ROUND((SUM(nb.avg_rpc_latency_ms * nb.sample_count) / NULLIF(SUM(nb.sample_count), 0))::numeric, 2) as avg_latency_ms,
      ROUND(percentile_cont(0.5) WITHIN GROUP (ORDER BY nb.avg_rpc_latency_ms)::numeric, 2) as p50_node_latency_ms,
      ROUND(percentile_cont(0.95) WITHIN GROUP (ORDER BY nb.avg_rpc_latency_ms)::numeric, 2) as p95_node_latency_ms,
      ROUND((SUM(nb.avg_disk_percent * nb.sample_count) / NULLIF(SUM(nb.sample_count), 0))::numeric, 2) as avg_disk_percent,
      COUNT(DISTINCT nb.node_id) as node_count
    FROM node_bucket nb
    JOIN skynet.nodes n ON n.id = nb.node_id
    GROUP BY nb.time, COALESCE(NULLIF(n.client_type, ''), 'unknown')
    ORDER BY nb.time
  `;

export const V1_NODES_LIST_SQL = (where: string, paramCount: number) => `
      SELECT
        n.id, n.name, n.network, n.role, n.status,
        -- IP: prefer explicit ipv4, fall back to fingerprint parsing.
        -- #205 — host(inet) casts to text so COALESCE branches share a type.
        COALESCE(host(n.ipv4), NULLIF(split_part(split_part(n.fingerprint, '@', 2), ':', 1), 'null'), n.host) AS ipv4,
        n.client_type, n.coinbase,
        n.created_at, n.last_heartbeat,
        n.last_seen,
        n.fingerprint,
        n.state_scheme,
        n.db_engine,
        n.storage_type,
        n.docker_image,
        n.startup_params,
        n.block_size_bytes,
        n.datadir_bytes AS node_size_bytes,
        n.datadir_measured_at AS node_size_at,
        -- Refs #852/#837/#814: agent-managed iff this node has an
        -- skynet.api_keys row (see lib/node-source.ts). api_keys is a
        -- handful of rows fleet-wide — cheap nested-loop against n.id
        -- (primary key), never a scan of node_metrics.
        EXISTS (SELECT 1 FROM skynet.api_keys ak WHERE ak.node_id = n.id) AS has_api_key,
        COALESCE(m.block_height, n.block_height) AS latest_block,
        m.peer_count,
        m.is_syncing,
        m.sync_percent,
        h.cpu_percent,
        h.memory_percent,
        h.disk_percent,
        h.disk_used_gb,
        h.disk_total_gb,
        m.tx_pool_pending,
        m.tx_pool_queued,
        m.rpc_latency_ms,
        m.client_version,
        m.node_type,
        h.os_type,
        h.os_release,
        h.os_arch,
        h.kernel_version,
        m.collected_at   AS metrics_at,
        n.sync_started_at,
        n.sync_completed_at,
        n.sync_duration_seconds,
        n.sync_start_block,
        n.sync_target_block,
        n.last_heartbeat::text AS cursor_key
      FROM skynet.nodes n
      -- #886: node_metrics holds two streams sharing one schema — ethstats
      -- per-block chain events (block_height/peer_count/is_syncing/
      -- sync_percent/tx_pool/rpc_latency_ms, never cpu/memory/disk/OS) and
      -- collector/agent host telemetry (adds cpu/memory/disk/OS/storage,
      -- and is the only stream to set them). A single "SELECT * ... ORDER BY
      -- collected_at DESC LIMIT 1" lateral join would silently null the
      -- host-only columns the moment the two streams' node_id sets stop
      -- being disjoint (they are today — verified 2026-07-30 — but nothing
      -- enforces it, see lib/node-metrics-stream.ts), so this is split into
      -- one lateral join per stream instead.
      LEFT JOIN LATERAL (
        SELECT block_height, peer_count, is_syncing, sync_percent,
               tx_pool_pending, tx_pool_queued, rpc_latency_ms,
               client_version, node_type, collected_at
        FROM skynet.node_metrics
        WHERE node_id = n.id
        ORDER BY collected_at DESC
        LIMIT 1
      ) m ON true
      LEFT JOIN LATERAL (
        SELECT cpu_percent, memory_percent, disk_percent, disk_used_gb,
               disk_total_gb, os_type, os_release, os_arch, kernel_version
        FROM skynet.node_metrics
        WHERE node_id = n.id
          AND ${HOST_TELEMETRY_SQL}
        ORDER BY collected_at DESC
        LIMIT 1
      ) h ON true
      ${where}
      ORDER BY n.last_heartbeat DESC NULLS LAST, n.id DESC
      LIMIT $${paramCount - 1}
      OFFSET $${paramCount}
    `;

export const V1_FLEET_OVERVIEW_STATUS_SQL = (networkFilter: string) => `WITH latest_chain AS (
        -- #886: chain-progress fields are written by BOTH node_metrics
        -- streams (ethstats per-block events + collector/agent host
        -- telemetry) and both correctly represent the node's current state.
        SELECT DISTINCT ON (node_id)
          node_id,
          block_height,
          sync_percent,
          peer_count,
          is_syncing,
          client_version,
          collected_at
        FROM skynet.node_metrics
        WHERE collected_at > NOW() - INTERVAL '5 minutes'
        ORDER BY node_id, collected_at DESC
      ),
      latest_host AS (
        -- #886: cpu/memory/disk exist ONLY on the host-telemetry stream —
        -- ethstats never sets them. Filtering to ${HOST_TELEMETRY_SQL} means
        -- "the latest row that actually reported these fields", so a fresher
        -- chain-event row can never mask a real, recent resource reading
        -- with null in the 'degraded' classification below (dormant today
        -- since the two streams' node_id sets are disjoint — verified
        -- 2026-07-30 — but not guaranteed, see lib/node-metrics-stream.ts).
        SELECT DISTINCT ON (node_id)
          node_id,
          cpu_percent,
          memory_percent,
          disk_percent
        FROM skynet.node_metrics
        WHERE collected_at > NOW() - INTERVAL '5 minutes'
          AND ${HOST_TELEMETRY_SQL}
        ORDER BY node_id, collected_at DESC
      )
      SELECT
        n.id,
        n.name,
        n.host,
        n.role,
        n.is_active,
        n.created_at,
        n.email,
        n.telegram,
        n.client_type,
        n.node_type,
        n.sync_mode,
        n.network,
        n.chain_id,
        n.stalled,
        m.block_height,
        m.sync_percent,
        m.peer_count,
        m.is_syncing,
        h.cpu_percent,
        h.memory_percent,
        h.disk_percent,
        m.client_version as last_client_version,
        m.collected_at,
        CASE
          WHEN m.collected_at IS NULL OR m.collected_at < NOW() - INTERVAL '2 minutes' THEN 'offline'
          WHEN m.is_syncing = true OR m.sync_percent < 100 THEN 'syncing'
          WHEN m.peer_count < 3 OR h.cpu_percent > 90 OR h.disk_percent > 90 THEN 'degraded'
          ELSE 'healthy'
        END as status
      FROM skynet.nodes n
      LEFT JOIN latest_chain m ON n.id = m.node_id
      LEFT JOIN latest_host h ON n.id = h.node_id
      WHERE n.is_active = true ${networkFilter}
      ORDER BY n.created_at DESC`;

export const V1_FLEET_STATUS_COUNTS_SQL = () => `
      WITH latest_chain AS (
        -- #886: node_metrics holds two streams — ethstats per-block chain
        -- events and collector/agent host telemetry. Chain-progress fields
        -- (block height, sync%, peers, is_syncing) are written by BOTH
        -- streams and both correctly describe "the node's current state",
        -- so this takes the true latest row regardless of which stream
        -- wrote it.
        SELECT DISTINCT ON (node_id)
          node_id,
          block_height,
          sync_percent,
          peer_count,
          is_syncing,
          client_version,
          collected_at
        FROM skynet.node_metrics
        WHERE collected_at > NOW() - INTERVAL '5 minutes'
        ORDER BY node_id, collected_at DESC
      ),
      latest_host AS (
        -- #886: cpu/memory/disk/OS/storage/health fields exist ONLY on the
        -- host-telemetry stream (collector.ts / both heartbeat routes) —
        -- ethstats' per-block INSERT never sets them. Filtering to
        -- ${HOST_TELEMETRY_SQL} means "the latest row that actually reported
        -- these fields", not "the latest row, whichever stream wrote it".
        -- The difference is dormant today (verified 2026-07-30: the two
        -- streams' node_id sets are currently disjoint) but would otherwise
        -- silently null out a real, recent disk/cpu reading in the
        -- 'degraded' classification below the moment any node writes both
        -- streams — see lib/node-metrics-stream.ts.
        SELECT DISTINCT ON (node_id)
          node_id,
          cpu_percent,
          memory_percent,
          disk_percent,
          chain_data_size,
          database_size,
          storage_type,
          -- iops_estimate is legacy and never written; live IOPS arrives as
          -- disk_iops via the agent heartbeat. Coalesce to surface real data.
          COALESCE(iops_estimate, ROUND(disk_iops)::integer) AS iops_estimate,
          os_type,
          os_release,
          os_arch,
          kernel_version,
          stall_hours,
          stalled_at_block,
          health_score
        FROM skynet.node_metrics
        WHERE collected_at > NOW() - INTERVAL '5 minutes'
          AND ${HOST_TELEMETRY_SQL}
        ORDER BY node_id, collected_at DESC
      ),
      prev_metrics AS (
        SELECT DISTINCT ON (node_id)
          node_id,
          block_height as prev_block_height,
          collected_at as prev_collected_at
        FROM skynet.node_metrics
        WHERE collected_at > NOW() - INTERVAL '10 minutes'
          AND collected_at < NOW() - INTERVAL '5 minutes'
        ORDER BY node_id, collected_at DESC
      ),
      peak_metrics AS (
        -- #804: the 30-day peak used to be a full scan of raw node_metrics
        -- (395ms parallel seq scan over 2.8M+ rows). skynet.node_metrics_hourly
        -- (migration 198) rolls up raw samples older than
        -- METRICS_ROLLUP_AFTER_HOURS (default 24h, see lib/metric-retention.ts)
        -- into per-node-per-hour max_block_height, so it answers the same
        -- question in under 1ms — but it lags behind "now" by that rollup
        -- window, so a naive swap to the rollup alone would silently drop the
        -- most recent hour(s) of peaks. Union the rollup for the older portion
        -- of the window with a raw lookup bounded to just the still-unrolled
        -- tail (from the newest completed rollup bucket to now), so the raw
        -- side stays a narrow, index-friendly slice regardless of how far
        -- back the 30-day window reaches.
        SELECT
          node_id,
          MAX(peak_block_height) as peak_block_height
        FROM (
          SELECT node_id, MAX(max_block_height) as peak_block_height
          FROM skynet.node_metrics_hourly
          WHERE bucket > NOW() - INTERVAL '30 days'
          GROUP BY node_id
          UNION ALL
          SELECT node_id, MAX(block_height) as peak_block_height
          FROM skynet.node_metrics
          -- Floor at 24h: if the rollup stalls, MAX(bucket) goes stale and the
          -- raw tail would span the whole 46M-row table (statement timeouts,
          -- fleet/status). The floor keeps it one day wide.
          WHERE collected_at > GREATEST(
            COALESCE(
              (SELECT MAX(bucket) FROM skynet.node_metrics_hourly),
              NOW() - INTERVAL '30 days'
            ),
            NOW() - INTERVAL '24 hours'
          )
          GROUP BY node_id
        ) peak_union
        GROUP BY node_id
      )
      SELECT
        n.id,
        n.name,
        n.host,
        n.role,
        n.is_active,
        n.created_at,
        n.email,
        n.telegram,
        n.client_type,
        n.node_type,
        n.network,
        n.chain_id,
        n.sync_mode,
        n.ipv4,
        n.ipv6,
        n.docker_image,
        -- Refs #852/#837/#814: agent-managed iff this node has an
        -- skynet.api_keys row (see lib/node-source.ts). api_keys is a
        -- handful of rows fleet-wide, so this is a cheap nested-loop against
        -- n.id (primary key), never a scan of node_metrics.
        EXISTS (SELECT 1 FROM skynet.api_keys ak WHERE ak.node_id = n.id) AS has_api_key,
        m.block_height,
        m.sync_percent,
        m.peer_count,
        m.is_syncing,
        h.cpu_percent,
        h.memory_percent,
        h.disk_percent,
        h.chain_data_size,
        h.database_size,
        h.storage_type,
        h.iops_estimate,
        m.client_version,
        h.os_type,
        h.os_release,
        h.os_arch,
        h.kernel_version,
        h.stall_hours,
        h.stalled_at_block,
        h.health_score,
        m.collected_at,
        pm.prev_block_height,
        pk.peak_block_height,
        CASE WHEN pm.prev_block_height IS NOT NULL AND m.block_height IS NOT NULL
          THEN m.block_height - pm.prev_block_height
          ELSE 0
        END as block_diff,
        CASE
          WHEN m.collected_at IS NULL OR m.collected_at < NOW() - INTERVAL '2 minutes' THEN 'offline'
          WHEN m.is_syncing = true OR m.sync_percent < 100 THEN 'syncing'
          WHEN m.peer_count < 3 OR h.cpu_percent > 90 OR h.disk_percent > 90 THEN 'degraded'
          ELSE 'healthy'
        END as status
      FROM skynet.nodes n
      LEFT JOIN latest_chain m ON n.id = m.node_id
      LEFT JOIN latest_host h ON n.id = h.node_id
      LEFT JOIN prev_metrics pm ON n.id = pm.node_id
      LEFT JOIN peak_metrics pk ON n.id = pk.node_id
      WHERE n.is_active = true
    `;

// ---- remaining app/api readers (#1097 slice 4). SQL text moved verbatim. ----

export const FLEET_NODES_SQL = `
      SELECT 
        n.id,
        n.name,
        n.host,
        n.role,
        n.location_city,
        n.location_country,
        n.is_active,
        m.block_height,
        m.sync_percent,
        m.peer_count,
        h.cpu_percent,
        h.memory_percent,
        h.disk_percent,
        m.rpc_latency_ms,
        m.is_syncing,
        m.collected_at as last_seen,
        CASE
          WHEN m.peer_count = 0 OR m.rpc_latency_ms > 5000 THEN 'offline'
          WHEN m.sync_percent >= 99 AND m.peer_count >= 3 THEN 'online'
          ELSE 'degraded'
        END as status
      FROM skynet.nodes n
      -- #886: node_metrics is two streams (ethstats per-block chain events +
      -- collector/agent host telemetry) sharing one schema; cpu/memory/disk
      -- exist only on the host-telemetry stream. Split into one lateral join
      -- per stream so a fresher chain-event row can never mask a real,
      -- recent resource reading with null — see lib/node-metrics-stream.ts.
      LEFT JOIN LATERAL (
        SELECT block_height, sync_percent, peer_count, rpc_latency_ms,
               is_syncing, collected_at
        FROM skynet.node_metrics
        WHERE node_id = n.id
        ORDER BY collected_at DESC
        LIMIT 1
      ) m ON true
      LEFT JOIN LATERAL (
        SELECT cpu_percent, memory_percent, disk_percent
        FROM skynet.node_metrics
        WHERE node_id = n.id
          AND ${HOST_TELEMETRY_SQL}
        ORDER BY collected_at DESC
        LIMIT 1
      ) h ON true
      WHERE n.is_active = true
      ORDER BY n.role, n.name
    `;

export const FLEET_STATS_SQL = `
      WITH latest_metrics AS (
        SELECT DISTINCT ON (node_id) 
          node_id, block_height, sync_percent, peer_count, rpc_latency_ms
        FROM skynet.node_metrics
        WHERE collected_at > NOW() - INTERVAL '5 minutes'
        ORDER BY node_id, collected_at DESC
      )
      SELECT 
        COUNT(*) as total_nodes,
        COUNT(*) FILTER (WHERE sync_percent >= 99 AND peer_count >= 3) as healthy_nodes,
        COUNT(*) FILTER (WHERE peer_count > 0 AND peer_count < 3 OR sync_percent < 99) as degraded_nodes,
        COUNT(*) FILTER (WHERE peer_count = 0 OR rpc_latency_ms > 5000) as offline_nodes,
        COALESCE(MAX(block_height), 0)::bigint as max_block_height,
        COALESCE(AVG(peer_count), 0)::int as avg_peers,
        COALESCE(AVG(sync_percent), 0)::numeric(5,2) as avg_sync
      FROM latest_metrics
    `;

export const DIAG_DISK_USAGE_SQL = `
          SELECT disk_percent, disk_used_gb, disk_total_gb
          FROM skynet.node_metrics
          WHERE node_id = $1
            AND ${HOST_TELEMETRY_SQL}
          ORDER BY collected_at DESC
          LIMIT 1
        `;

export const DIAG_MEMORY_PERCENT_SQL = `
          SELECT memory_percent
          FROM skynet.node_metrics
          WHERE node_id = $1
            AND ${HOST_TELEMETRY_SQL}
          ORDER BY collected_at DESC
          LIMIT 1
        `;

export const SOCIAL_CARD_METRICS_SQL = `SELECT
        AVG(block_height)::bigint as avg_block_height,
        MAX(block_height)::bigint as max_block_height,
        SUM(peer_count) as total_peers,
        COUNT(DISTINCT node_id) as active_nodes
      FROM skynet.node_metrics
      WHERE collected_at > NOW() - INTERVAL '5 minutes'
        AND chain_id = $1`;

export const INCIDENT_REPLAY_NODES_SQL = (nodeFilter: string) => `
      SELECT DISTINCT ON (n.id)
        n.id AS node_id,
        n.name,
        n.role,
        n.location_lat,
        n.location_lng,
        n.location_country,
        n.location_city,
        nm.block_height,
        nm.peer_count,
        nm.is_syncing,
        nm.sync_percent,
        nm.health_score,
        nm.cpu_percent,
        nm.memory_percent,
        nm.disk_percent,
        nm.client_version,
        nm.client_type,
        nm.collected_at
      FROM skynet.nodes n
      LEFT JOIN skynet.node_metrics nm
        ON nm.node_id = n.id AND nm.collected_at <= $1
      ${nodeFilter}
      ORDER BY n.id, nm.collected_at DESC NULLS LAST
    `;

export const LEGACY_METRICS_FLEET_MAX_HEIGHT_SQL = `SELECT COALESCE(MAX(block_height), 0) as max_height
         FROM skynet.node_metrics
         WHERE collected_at > NOW() - INTERVAL '5 minutes'`;

export const NODE_METRICS_BUCKETED_SQL = (bucketExpr: string, timeFilter: string) => `
      WITH bucketed AS (
        SELECT 
          ${bucketExpr} as time_bucket,
          AVG(block_height)::bigint as block_height,
          AVG(sync_percent)::numeric(5,2) as sync_percent,
          AVG(peer_count)::int as peer_count,
          AVG(cpu_percent)::numeric(5,2) as cpu_percent,
          AVG(memory_percent)::numeric(5,2) as memory_percent,
          AVG(disk_percent)::numeric(5,2) as disk_percent,
          AVG(rpc_latency_ms)::int as rpc_latency_ms,
          BOOL_OR(is_syncing) as is_syncing,
          COUNT(*) as sample_count
        FROM skynet.node_metrics
        WHERE node_id = $1 ${timeFilter}
        GROUP BY time_bucket
        ORDER BY time_bucket ASC
      )
      SELECT * FROM bucketed
    `;

export const NODES_LIST_LATEST_SQL = `
      WITH latest_metrics AS (
        SELECT DISTINCT ON (node_id)
          node_id, block_height, sync_percent, peer_count, cpu_percent,
          memory_percent, disk_percent, rpc_latency_ms, is_syncing,
          client_version, collected_at
        FROM skynet.node_metrics
        WHERE collected_at > NOW() - INTERVAL '5 minutes'
        ORDER BY node_id, collected_at DESC
      )
      SELECT 
        n.*,
        m.block_height,
        m.sync_percent,
        m.peer_count,
        m.cpu_percent,
        m.memory_percent,
        m.disk_percent,
        m.rpc_latency_ms,
        m.is_syncing,
        m.client_version,
        m.collected_at as last_seen
      FROM skynet.nodes n
      LEFT JOIN latest_metrics m ON m.node_id = n.id
      ORDER BY n.created_at DESC
    `;

export const V2_COSTS_NODES_SQL = `
      SELECT
        n.id,
        n.name,
        n.client_type,
        n.network,
        h.disk_used_gb,
        h.disk_total_gb,
        nm.peer_count,
        nm.block_height,
        nm.collected_at
      FROM skynet.nodes n
      LEFT JOIN LATERAL (
        SELECT peer_count, block_height, collected_at
        FROM skynet.node_metrics
        WHERE node_id = n.id
        ORDER BY collected_at DESC
        LIMIT 1
      ) nm ON true
      -- #886: disk_used_gb/disk_total_gb (the whole point of this endpoint —
      -- storage cost is estimated from them) exist ONLY on the host-
      -- telemetry stream, never on ethstats' per-block chain-event rows.
      -- Sourcing them from "the latest row regardless of stream" would
      -- silently zero out a real, recent disk reading — and this endpoint
      -- turns that directly into a dollar figure. See
      -- lib/node-metrics-stream.ts.
      LEFT JOIN LATERAL (
        SELECT disk_used_gb, disk_total_gb
        FROM skynet.node_metrics
        WHERE node_id = n.id
          AND ${HOST_TELEMETRY_SQL}
        ORDER BY collected_at DESC
        LIMIT 1
      ) h ON true
      WHERE n.is_active = true
      ORDER BY n.name
    `;

export const V2_FLEET_HISTORY_SQL = (nodeIds?: unknown[] | null) => `
      WITH buckets AS (
        SELECT generate_series(
          $1::timestamptz,
          $2::timestamptz,
          INTERVAL '1 minute' * $${nodeIds?.length ? 4 : 3}
        ) AS bucket_end
      ),
      candidate_nodes AS (
        SELECT id AS node_id
        FROM skynet.nodes
        ${nodeIds?.length ? 'WHERE id = ANY($3::uuid[])' : ''}
      ),
      latest_per_node AS (
        SELECT
          b.bucket_end,
          n.node_id,
          nm.health_score,
          nm.block_height,
          nm.peer_count
        FROM buckets b
        CROSS JOIN candidate_nodes n
        JOIN LATERAL (
          SELECT health_score, block_height, peer_count
          FROM skynet.node_metrics
          WHERE node_id = n.node_id
            AND collected_at <= b.bucket_end
            AND collected_at > b.bucket_end - INTERVAL '10 minutes'
          ORDER BY collected_at DESC
          LIMIT 1
        ) nm ON true
      )
      SELECT
        bucket_end,
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE health_score >= 80) AS online,
        COUNT(*) FILTER (WHERE health_score >= 50 AND health_score < 80) AS degraded,
        COUNT(*) FILTER (WHERE health_score < 50 OR health_score IS NULL) AS offline,
        COALESCE(AVG(health_score), 0)::real AS avg_health,
        COALESCE(AVG(block_height), 0)::bigint AS avg_block_height,
        COALESCE(AVG(peer_count), 0)::real AS avg_peer_count
      FROM latest_per_node
      GROUP BY bucket_end
      ORDER BY bucket_end;
    `;

export const V2_NETWORK_HEALTH_SQL = `
      -- Latest row per active node via LATERAL + idx_metrics_node_time
      -- (node_id, collected_at DESC). DISTINCT ON over the whole 47M-row table
      -- did not finish in 30 s.
      WITH latest AS (
        SELECT
          m.node_id,
          m.block_height,
          m.peer_count,
          m.sync_percent,
          m.is_syncing,
          m.collected_at,
          n.last_heartbeat
        FROM skynet.nodes n
        CROSS JOIN LATERAL (
          SELECT node_id, block_height, peer_count, sync_percent, is_syncing, collected_at
          FROM skynet.node_metrics
          WHERE node_id = n.id
          ORDER BY collected_at DESC
          LIMIT 1
        ) m
        WHERE n.is_active = true
      )
      SELECT
        COUNT(*)::int                                         AS total_nodes,
        COUNT(*) FILTER (
          WHERE last_heartbeat >= NOW() - INTERVAL '5 minutes'
          AND NOT is_syncing
        )::int                                                AS online_nodes,
        COUNT(*) FILTER (
          WHERE last_heartbeat < NOW() - INTERVAL '5 minutes'
          OR last_heartbeat IS NULL
        )::int                                                AS offline_nodes,
        COUNT(*) FILTER (WHERE is_syncing)::int              AS syncing_nodes,
        MAX(block_height)                                     AS max_block_height,
        ROUND(AVG(block_height))::bigint                     AS avg_block_height,
        ROUND(AVG(sync_percent)::numeric, 2)                 AS avg_sync_percent,
        SUM(peer_count)::int                                  AS total_peers,
        ROUND(AVG(peer_count)::numeric, 1)                   AS avg_peers
      FROM latest
    `;

export const V2_NETWORK_HEIGHT_SQL = `
      SELECT MAX(block_height) AS height
      FROM skynet.node_metrics
      WHERE collected_at > NOW() - INTERVAL '5 minutes'
    `;

export const V2_BENCHMARK_SQL = `
    WITH latest_chain AS (
      -- #886: chain-progress fields are written by BOTH node_metrics streams
      -- (ethstats per-block events + collector/agent host telemetry) and
      -- both correctly describe the node's current state.
      SELECT DISTINCT ON (node_id)
        node_id,
        block_height,
        sync_percent,
        peer_count,
        is_syncing,
        rpc_latency_ms,
        client_version,
        collected_at
      FROM skynet.node_metrics
      WHERE collected_at > NOW() - INTERVAL '5 minutes'
      ORDER BY node_id, collected_at DESC
    ),
    latest_host AS (
      -- #886: cpu/memory/disk exist ONLY on the host-telemetry stream —
      -- ethstats never sets them. See lib/node-metrics-stream.ts.
      SELECT DISTINCT ON (node_id)
        node_id,
        cpu_percent,
        memory_percent,
        disk_percent
      FROM skynet.node_metrics
      WHERE collected_at > NOW() - INTERVAL '5 minutes'
        AND ${HOST_TELEMETRY_SQL}
      ORDER BY node_id, collected_at DESC
    ),
    prev_metrics AS (
      SELECT DISTINCT ON (node_id)
        node_id,
        block_height as prev_block_height
      FROM skynet.node_metrics
      WHERE collected_at > NOW() - INTERVAL '10 minutes'
        AND collected_at < NOW() - INTERVAL '5 minutes'
      ORDER BY node_id, collected_at DESC
    )
    SELECT
      n.id,
      n.name,
      n.host,
      n.role,
      n.network,
      n.node_type,
      n.client_type,
      n.sync_percent AS node_sync_percent,
      m.block_height,
      m.sync_percent AS metric_sync_percent,
      m.peer_count,
      m.is_syncing,
      h.cpu_percent,
      h.memory_percent,
      h.disk_percent,
      m.rpc_latency_ms,
      m.client_version,
      m.collected_at,
      pm.prev_block_height
    FROM skynet.nodes n
    LEFT JOIN latest_chain m ON n.id = m.node_id
    LEFT JOIN latest_host h ON n.id = h.node_id
    LEFT JOIN prev_metrics pm ON n.id = pm.node_id
    WHERE n.is_active = true
      AND ($1::text = 'all' OR n.network = $1)
      AND ($2::text = 'all' OR n.role = $2)
    ORDER BY n.name
  `;

export const COLLECTOR_LAST_RUN_SQL = 'SELECT MAX(collected_at) as last_run FROM skynet.node_metrics';

/**
 * Keyset predicate for V1_NODES_LIST_SQL (#1151), matching
 * ORDER BY last_heartbeat DESC NULLS LAST, id DESC. `sortKeyParam`/`idParam`
 * are 1-based placeholder numbers; a null sort key means the cursor sits in
 * the trailing NULL-heartbeat block.
 */
export const V1_NODES_KEYSET_SQL = (sortKey: unknown, sortKeyParam: number, idParam: number) =>
  sortKey === null
    ? `(n.last_heartbeat IS NULL AND n.id < $${idParam}::uuid)`
    : `(n.last_heartbeat IS NULL OR n.last_heartbeat < $${sortKeyParam}::timestamptz OR (n.last_heartbeat = $${sortKeyParam}::timestamptz AND n.id < $${idParam}::uuid))`;
