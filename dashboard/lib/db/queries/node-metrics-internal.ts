/**
 * skynet.node_metrics queries for lib/**, services/** and the standalone
 * servers (#1097). Same SQL the callers used to inline; moved here verbatim so
 * the #886 split is one edit. Kept apart from node-metrics.ts (separate slice).
 *
 * Every function takes an executor `exec(sql, params?)` instead of importing
 * a DB client, so each caller keeps its own transport (lib/db `query`, the
 * war-room timeout wrappers, ws-server's private Pool) and this file stays
 * import-free for ws-server.ts. Each returns whatever `exec` returns.
 */

export type Exec<R = any> = (sql: string, params?: any[]) => Promise<R>;

// ── writes ──────────────────────────────────────────────────

/** collector.ts: dynamic-column INSERT. `columns` are the caller's own keys. */
export function insertDynamicRow<R>(exec: Exec<R>, columns: string[], values: unknown[]): Promise<R> {
  const placeholders = values.map((_, i) => `$${i + 1}`).join(', ');
  return exec(
    `INSERT INTO skynet.node_metrics (${columns.join(', ')}) VALUES (${placeholders})`,
    values as any[]
  );
}

/** ingest/persist.ts: OTLP / remote-write mapped row. */
export function insertIngestedRow<R>(exec: Exec<R>, params: unknown[]): Promise<R> {
  return exec(
    `INSERT INTO skynet.node_metrics
       (node_id, block_height, sync_percent, peer_count, tx_pool_pending, tx_pool_queued, is_syncing, collected_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    params as any[]
  );
}

/** ethstats-ingest.ts: per-block ethstats row. */
export function insertEthstatsRow<R>(exec: Exec<R>, params: unknown[]): Promise<R> {
  return exec(
    `INSERT INTO skynet.node_metrics
         (node_id, block_height, block_hash, peer_count, is_syncing,
          client_type, client_version, rpc_latency_ms, tx_pool_pending,
          gas_price, gas_used, gas_limit, difficulty, tx_count, block_time,
          collected_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
               NOW())`,
    params as any[]
  );
}

/** metric-retention.ts: one capped DELETE batch of raw rows older than `before`. */
export function deleteRawBatchBefore<R>(exec: Exec<R>, before: unknown, limit: number): Promise<R> {
  return exec(
    `DELETE FROM skynet.node_metrics
         WHERE ctid IN (
           SELECT ctid FROM skynet.node_metrics
             WHERE collected_at < $1
             LIMIT $2
         )`,
    [before, limit]
  );
}

/** metric-retention.ts: is any raw row older than `before`? */
export function hasRowsBefore<R>(exec: Exec<R>, before: unknown): Promise<R> {
  return exec(
    `SELECT EXISTS (SELECT 1 FROM skynet.node_metrics WHERE collected_at < $1) AS has_backlog`,
    [before]
  );
}

/** metric-retention.ts: capped count of raw rows older than `before`. */
export function countRowsBeforeCapped<R>(exec: Exec<R>, before: unknown, cap: number): Promise<R> {
  return exec(
    `SELECT COUNT(*)::BIGINT AS n FROM (
         SELECT 1 FROM skynet.node_metrics WHERE collected_at < $1 LIMIT $2
       ) capped`,
    [before, cap]
  );
}

// ── collector / health / self-monitor / explorer-watchdog ───

export function latestHealthInputsLast5m<R>(exec: Exec<R>): Promise<R> {
  return exec(`
    WITH latest_metrics AS (
      SELECT DISTINCT ON (node_id)
        node_id,
        block_height,
        sync_percent,
        peer_count,
        rpc_latency_ms
      FROM skynet.node_metrics
      WHERE collected_at > NOW() - INTERVAL '5 minutes'
      ORDER BY node_id, collected_at DESC
    )
    SELECT
      node_id,
      block_height,
      sync_percent,
      peer_count,
      rpc_latency_ms,
      CASE
        WHEN sync_percent >= 99 AND peer_count >= 3 AND rpc_latency_ms < 1000 THEN 'healthy'
        WHEN peer_count = 0 OR rpc_latency_ms > 5000 THEN 'offline'
        ELSE 'degraded'
      END as health_status
    FROM latest_metrics
  `);
}

export function maxBlockHeightLast10m<R>(exec: Exec<R>): Promise<R> {
  return exec(
    `SELECT MAX(block_height) AS tip
         FROM skynet.node_metrics
        WHERE collected_at > NOW() - INTERVAL '10 minutes'`
  );
}

export function newestCollectedAt<R>(exec: Exec<R>): Promise<R> {
  return exec(
    `SELECT collected_at AS last_ingest
         FROM skynet.node_metrics
         ORDER BY collected_at DESC
         LIMIT 1`
  );
}

export function maxBlockHeightLast15m<R>(exec: Exec<R>): Promise<R> {
  return exec(
    `SELECT MAX(block_height) AS last_block
         FROM skynet.node_metrics
         WHERE collected_at > NOW() - INTERVAL '15 minutes'`
  );
}

export function maxCollectedAt<R>(exec: Exec<R>): Promise<R> {
  return exec(`SELECT MAX(collected_at) AS last_heartbeat FROM skynet.node_metrics`);
}

// ── alert-engine ────────────────────────────────────────────

/** `heartbeatCol` is one of two literals chosen by the caller, never user input. */
export function latestSamplesWithNodes<R>(
  exec: Exec<R>,
  heartbeatCol: 'n.last_heartbeat' | 'n.last_seen',
  nodeId?: string | null
): Promise<R> {
  const nodeFilter = nodeId ? 'AND n.id = $1' : '';
  const params = nodeId ? [nodeId] : [];
  return exec(`
    WITH latest AS (
      SELECT DISTINCT ON (node_id)
             node_id, block_height, peer_count, cpu_percent, memory_percent,
             disk_percent, collected_at
      FROM skynet.node_metrics
      ORDER BY node_id, collected_at DESC
    )
    SELECT n.id AS node_id, n.name AS node_name, ${heartbeatCol} AS last_heartbeat,
           l.block_height, l.peer_count, l.cpu_percent, l.memory_percent,
           l.disk_percent, l.collected_at AS last_metric_at,
           (SELECT MAX(block_height) FROM latest) AS fleet_max_height,
           n.tags, n.role, n.location_country, n.network, n.client_type
    FROM skynet.nodes n
    LEFT JOIN latest l ON l.node_id = n.id
    WHERE n.is_active = true
      ${nodeFilter}
  `, params);
}

/** `nodeFilter` is '' or 'AND n.id = $2' (caller-built, no user input); params = [threshold, nodeId?]. */
export function syncStalledNodes<R>(exec: Exec<R>, nodeFilter: string, params: unknown[]): Promise<R> {
  return exec(`
        WITH metric_window AS (
          SELECT node_id,
                 MIN(block_height) AS min_bh,
                 MAX(block_height) AS max_bh,
                 MAX(collected_at) AS last_seen
          FROM skynet.node_metrics
          WHERE collected_at > NOW() - ($1 || ' minutes')::interval
          GROUP BY node_id
        )
        SELECT w.node_id, n.name AS node_name, w.max_bh AS block_height
        FROM metric_window w
        JOIN skynet.nodes n ON n.id = w.node_id AND n.is_active = true
        WHERE w.min_bh = w.max_bh
          AND w.last_seen > NOW() - INTERVAL '5 minutes'
          ${nodeFilter}
      `, params as any[]);
}

export function divergentBlockHashes<R>(exec: Exec<R>): Promise<R> {
  return exec(`
          SELECT block_height,
                 array_agg(DISTINCT block_hash) AS hashes,
                 array_agg(DISTINCT node_id)    AS node_ids
          FROM (
            SELECT DISTINCT ON (node_id) node_id, block_height, block_hash
            FROM skynet.node_metrics
            WHERE collected_at > NOW() - INTERVAL '5 minutes'
              AND block_hash IS NOT NULL
            ORDER BY node_id, collected_at DESC
          ) latest
          GROUP BY block_height
          HAVING COUNT(DISTINCT block_hash) > 1
        `);
}

// ── operator-reports / sla ──────────────────────────────────

export function occupiedBucketCount<R>(
  exec: Exec<R>,
  bucketSeconds: number,
  nodeId: string,
  startIso: string,
  endIso: string
): Promise<R> {
  return exec(
    `SELECT COUNT(DISTINCT
             to_timestamp(floor(extract(epoch from collected_at) / ${bucketSeconds})
                          * ${bucketSeconds})) AS occupied
       FROM skynet.node_metrics
      WHERE node_id = $1 AND collected_at >= $2 AND collected_at < $3`,
    [nodeId, startIso, endIso]
  );
}

/** sla.ts availability. `nodeFilter`/`streamFilter` are caller-built SQL fragments (no user input). */
export function slaOccupiedBuckets<R>(
  exec: Exec<R>,
  bucketSeconds: number,
  nodeFilter: string,
  streamFilter: string,
  params: unknown[]
): Promise<R> {
  return exec(
    `SELECT COUNT(*) AS occupied_buckets FROM (
         SELECT floor(extract(epoch from collected_at) / ${bucketSeconds}) AS bucket
           FROM skynet.node_metrics
          WHERE collected_at >= $1 AND collected_at < $2 ${nodeFilter} ${streamFilter}
          GROUP BY bucket
       ) occupied`,
    params as any[]
  );
}

/** sla.ts value metrics. `column`/`op` come from validated own code, never raw input. */
export function slaColumnAttainment<R>(
  exec: Exec<R>,
  column: string,
  op: '>=' | '<=',
  thresholdParam: number,
  nodeFilter: string,
  streamFilter: string,
  params: unknown[]
): Promise<R> {
  return exec(
    `SELECT COUNT(${column}) AS sample_count,
            COUNT(*) FILTER (WHERE ${column} ${op} $${thresholdParam}) AS passing_count
       FROM skynet.node_metrics
      WHERE collected_at >= $1 AND collected_at < $2 ${nodeFilter} ${streamFilter}`,
    params as any[]
  );
}

// ── equivocation-detector / signing-grid ────────────────────

export function blockObservations<R>(exec: Exec<R>, windowHours: number): Promise<R> {
  return exec(
    `SELECT block_height,
            LOWER(block_producer) AS producer,
            LOWER(block_hash)     AS block_hash,
            MIN(round_number)     AS round_number,
            MAX(collected_at)     AS observed_at
     FROM skynet.node_metrics
     WHERE block_height IS NOT NULL
       AND block_producer IS NOT NULL
       AND block_hash IS NOT NULL
       AND collected_at >= NOW() - make_interval(hours => $1)
     GROUP BY block_height, LOWER(block_producer), LOWER(block_hash)`,
    [windowHours]
  );
}

export function signingBlocks<R>(exec: Exec<R>, count: number): Promise<R> {
  return exec(
    `SELECT block_height,
            MAX(block_producer)          AS block_producer,
            MAX(expected_block_producer) AS expected_block_producer,
            BOOL_OR(COALESCE(gap_block_detected, FALSE)) AS gap_detected,
            MAX(collected_at)            AS observed_at
     FROM skynet.node_metrics
     WHERE block_height IS NOT NULL
       AND (block_producer IS NOT NULL OR expected_block_producer IS NOT NULL)
     GROUP BY block_height
     ORDER BY block_height DESC
     LIMIT $1`,
    [count]
  );
}

// ── ingest-audit / websocket / alert-investigator / cron-tasks ──

export function activeNodeSamplesAsc<R>(exec: Exec<R>, lookbackMinutes: string): Promise<R> {
  return exec(
    `SELECT m.node_id, n.name AS node_name,
            EXTRACT(EPOCH FROM m.collected_at) * 1000 AS collected_at_ms,
            m.block_height,
            m.block_time
       FROM skynet.node_metrics m
       JOIN skynet.nodes n ON n.id = m.node_id
      WHERE n.is_active = true
        AND m.collected_at > NOW() - ($1 || ' minutes')::interval
      ORDER BY m.node_id, m.collected_at ASC`,
    [lookbackMinutes]
  );
}

/** Cardinality guard: distinct node names (skynet.nodes) + client versions in 24h. */
export function cardinalityCounts<R>(exec: Exec<R>): Promise<R> {
  return exec(
    `SELECT
       (SELECT COUNT(DISTINCT name) FROM skynet.nodes) AS node_names,
       (SELECT COUNT(DISTINCT client_version) FROM skynet.node_metrics
         WHERE client_version IS NOT NULL
           AND collected_at > NOW() - INTERVAL '24 hours') AS client_versions`
  );
}

export function latestPerActiveNodeLast10m<R>(exec: Exec<R>): Promise<R> {
  return exec(`
    SELECT DISTINCT ON (m.node_id)
      m.node_id,
      n.name   AS node_name,
      m.block_height,
      m.peer_count,
      m.is_syncing,
      m.collected_at,
      n.last_heartbeat
    FROM skynet.node_metrics m
    JOIN skynet.nodes n ON n.id = m.node_id AND n.is_active = true
    WHERE m.collected_at > NOW() - INTERVAL '10 minutes'
    ORDER BY m.node_id, m.collected_at DESC
  `);
}

export function metricHistoryAroundAlert<R>(exec: Exec<R>, nodeId: string, triggeredAt: string): Promise<R> {
  return exec(
    `SELECT collected_at, block_height, peer_count, cpu_percent,
            memory_percent, disk_percent
       FROM skynet.node_metrics
      WHERE node_id = $1
        AND collected_at BETWEEN $2::timestamptz - INTERVAL '2 hours'
                             AND $2::timestamptz + INTERVAL '5 minutes'
      ORDER BY collected_at ASC
      LIMIT 120`,
    [nodeId, triggeredAt]
  );
}

export function avgGasPriceByDay<R>(exec: Exec<R>, interval: string): Promise<R> {
  return exec(
    `SELECT
       TO_CHAR(collected_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') as day,
       AVG((metrics->>'gasPrice')::numeric)::float8 as "avgGasPriceGwei"
     FROM skynet.node_metrics
     WHERE collected_at > NOW() - $1::interval
       AND (metrics->>'gasPrice')::numeric > 0
     GROUP BY 1
     ORDER BY 1`,
    [interval]
  );
}

// ── runbook-engine ──────────────────────────────────────────

export function latestBlockHeightForNode<R>(exec: Exec<R>, nodeId: string): Promise<R> {
  return exec(
    `SELECT block_height FROM skynet.node_metrics
       WHERE node_id = $1 ORDER BY collected_at DESC LIMIT 1`,
    [nodeId]
  );
}

export function latestPeerCountForNode<R>(exec: Exec<R>, nodeId: string): Promise<R> {
  return exec(
    `SELECT peer_count FROM skynet.node_metrics
         WHERE node_id = $1 ORDER BY collected_at DESC LIMIT 1`,
    [nodeId]
  );
}

// ── scoring-engine / query-builder (SQL fragments / names) ──

/** LEFT JOIN LATERAL fragment: newest host-telemetry row per `n.id`. `hostTelemetrySql` = HOST_TELEMETRY_SQL. */
export function latestHostMetricsJoinSql(hostTelemetrySql: string): string {
  return `
  LEFT JOIN LATERAL (
    SELECT cpu_percent, memory_percent, disk_percent
    FROM skynet.node_metrics
    WHERE node_id = n.id
      AND ${hostTelemetrySql}
    ORDER BY collected_at DESC
    LIMIT 1
  ) lm ON true
`;
}

/** Fully-qualified table name for the query-builder dataset registry. */
export const NODE_METRICS_TABLE = 'skynet.node_metrics';

// ── consensus-war-room ──────────────────────────────────────

// Network head = highest block_height a node reported in the last 2 minutes.
// Read from skynet.nodes (updated on every ethstats/heartbeat event), not from
// node_metrics, which is sampled once a minute per node. One row, same shape as
// before; prev_* stay NULL (the old rows all shared one height, so the caller's
// block-time estimate already fell back to its default).
export function networkHeadRecentBlocks<R>(exec: Exec<R>): Promise<R> {
  return exec(
    `SELECT MAX(block_height) AS block_height, MAX(last_seen) AS collected_at,
       NULL::bigint AS prev_height, NULL::timestamptz AS prev_time
     FROM skynet.nodes
     WHERE block_height IS NOT NULL
       AND last_seen > NOW() - INTERVAL '2 minutes'
     HAVING MAX(block_height) IS NOT NULL`,
    []
  );
}

export function latestQcRow<R>(exec: Exec<R>): Promise<R> {
  return exec(
    `SELECT block_height, qc_valid, qc_signatures, qc_threshold
     FROM skynet.node_metrics
     WHERE block_height IS NOT NULL AND qc_valid IS NOT NULL
     ORDER BY collected_at DESC
     LIMIT 1`,
    []
  );
}

export function distinctBlocksLast24h<R>(exec: Exec<R>): Promise<R> {
  return exec(
    `SELECT COUNT(DISTINCT block_height) AS total
     FROM skynet.node_metrics
     WHERE block_height IS NOT NULL AND collected_at > NOW() - INTERVAL '24 hours'`,
    []
  );
}

export function avgVoteParticipationLast1h<R>(exec: Exec<R>): Promise<R> {
  return exec(
    `SELECT AVG(vote_participation_percent) AS avg_p
     FROM skynet.node_metrics
     WHERE collected_at > NOW() - INTERVAL '1 hour'
       AND block_producer IS NOT NULL`,
    []
  );
}

export function qcValidityLast1h<R>(exec: Exec<R>): Promise<R> {
  return exec(
    `SELECT
       COUNT(*) FILTER (WHERE qc_valid = true) AS valid,
       COUNT(*) FILTER (WHERE qc_valid IS NOT NULL) AS total
     FROM skynet.node_metrics
     WHERE collected_at > NOW() - INTERVAL '1 hour'
       AND qc_valid IS NOT NULL`,
    []
  );
}

export function distinctBlocksLast1h<R>(exec: Exec<R>): Promise<R> {
  return exec(
    `SELECT COUNT(DISTINCT block_height) AS total
     FROM skynet.node_metrics
     WHERE block_height IS NOT NULL AND collected_at > NOW() - INTERVAL '1 hour'`,
    []
  );
}

/** Newest row at the network head (war-room and ws-server consensus snapshot). */
export function consensusSnapshotRow<R>(exec: Exec<R>): Promise<R> {
  return exec(
    `SELECT block_height, consensus_epoch, qc_valid, qc_signatures,
            vote_participation_percent, gap_block_detected
     FROM skynet.node_metrics
     WHERE block_height = (
       SELECT MAX(block_height) FROM skynet.node_metrics
       WHERE block_height IS NOT NULL AND collected_at > NOW() - INTERVAL '2 minutes'
     )
     ORDER BY collected_at DESC
     LIMIT 1`
  );
}

// ── background-jobs ─────────────────────────────────────────

export function latestBlockHashPerActiveNode<R>(exec: Exec<R>): Promise<R> {
  return exec(`
      SELECT
        n.id         AS node_id,
        n.name       AS node_name,
        n.client_type,
        m.block_height,
        m.block_hash
      FROM skynet.nodes n
      CROSS JOIN LATERAL (
        SELECT block_height, block_hash
        FROM skynet.node_metrics
        WHERE node_id = n.id
          AND collected_at > NOW() - INTERVAL '15 minutes'
        ORDER BY collected_at DESC
        LIMIT 1
      ) m
      WHERE n.is_active = true
        AND n.last_heartbeat > NOW() - INTERVAL '5 minutes'
        AND m.block_hash IS NOT NULL
    `);
}

export function activeNodesReportingAtHeight<R>(exec: Exec<R>, height: number): Promise<R> {
  return exec(
    `SELECT DISTINCT ON (n.id)
           n.id         AS node_id,
           n.name       AS node_name,
           n.client_type,
           m.block_height,
           m.block_hash
         FROM skynet.nodes n
         JOIN skynet.node_metrics m ON m.node_id = n.id
        WHERE m.block_height = $1
          AND m.block_hash IS NOT NULL
          AND n.is_active = true
        ORDER BY n.id, m.collected_at DESC`,
    [height]
  );
}

/** `lookbackMinutes` is an interpolated integer constant from the caller. */
export function stallRiskFleetHistory<R>(exec: Exec<R>, lookbackMinutes: number): Promise<R> {
  return exec(`
      SELECT m.node_id, n.name AS node_name, m.block_height, m.peer_count, m.collected_at
        FROM skynet.node_metrics m
        JOIN skynet.nodes n ON n.id = m.node_id AND n.is_active = true
       WHERE m.collected_at > NOW() - INTERVAL '${lookbackMinutes} minutes'
         AND n.last_heartbeat > NOW() - INTERVAL '5 minutes'
       ORDER BY m.node_id, m.collected_at ASC
    `);
}

export function stallOutcomeCheck<R>(exec: Exec<R>, nodeId: string): Promise<R> {
  return exec(
    `SELECT
           COUNT(*) >= 2 AND MIN(block_height) = MAX(block_height) AS flat,
           MAX(collected_at) > NOW() - INTERVAL '5 minutes'        AS online
           FROM skynet.node_metrics
          WHERE node_id = $1
            AND collected_at > NOW() - INTERVAL '10 minutes'`,
    [nodeId]
  );
}

/** `lookbackHours` is an interpolated numeric constant from the caller. */
export function diskPercentFleetHistory<R>(exec: Exec<R>, lookbackHours: number): Promise<R> {
  return exec(`
      SELECT m.node_id, n.name AS node_name, m.disk_percent, m.collected_at
        FROM skynet.node_metrics m
        JOIN skynet.nodes n ON n.id = m.node_id AND n.is_active = true
       WHERE m.collected_at > NOW() - INTERVAL '${lookbackHours} hours'
         AND n.last_heartbeat > NOW() - INTERVAL '5 minutes'
         AND m.disk_percent IS NOT NULL
       ORDER BY m.node_id, m.collected_at ASC
    `);
}

// ── ws-server (own Pool) ────────────────────────────────────

// Live values come from skynet.nodes, which every ethstats/heartbeat event
// updates; node_metrics is sampled once a minute per node, so its latest row
// can be up to a minute old. Columns nodes does not keep come from that row.
export function latestRowPerNodeWide<R>(exec: Exec<R>): Promise<R> {
  return exec(`
      SELECT m.node_id, COALESCE(n.block_height, m.block_height) AS block_height,
        COALESCE(n.sync_percent, m.sync_percent) AS sync_percent,
        COALESCE(n.peer_count, m.peer_count) AS peer_count,
        COALESCE(n.cpu_percent, m.cpu_percent) AS cpu_percent,
        COALESCE(n.memory_percent, m.memory_percent) AS memory_percent,
        COALESCE(n.disk_percent, m.disk_percent) AS disk_percent,
        COALESCE(n.pending_tx, m.tx_pool_pending) AS tx_pool_pending, m.tx_pool_queued,
        m.gas_price, m.tps, m.rpc_latency_ms,
        COALESCE(n.is_syncing, m.is_syncing) AS is_syncing,
        COALESCE(n.client_version, m.client_version) AS client_version,
        COALESCE(n.coinbase, m.coinbase) AS coinbase,
        GREATEST(n.last_seen, m.collected_at) AS collected_at
      FROM skynet.nodes n
      CROSS JOIN LATERAL (
        SELECT node_id, block_height, sync_percent, peer_count, cpu_percent,
          memory_percent, disk_percent, tx_pool_pending, tx_pool_queued,
          gas_price, tps, rpc_latency_ms, is_syncing, client_version, coinbase,
          collected_at
        FROM skynet.node_metrics m
        WHERE m.node_id = n.id
        ORDER BY m.collected_at DESC
        LIMIT 1
      ) m
    `);
}

/**
 * #1149: per-node median clock offset (ms) over the last `windowMinutes`,
 * with the sample count. Rows with a NULL offset (unmeasured) are ignored.
 * `nodeId` null = every active node.
 */
export function clockOffsetMedians<R>(
  exec: Exec<R>,
  windowMinutes: number,
  nodeId?: string | null
): Promise<R> {
  const nodeFilter = nodeId ? 'AND n.id = $2' : '';
  const params: unknown[] = nodeId ? [windowMinutes, nodeId] : [windowMinutes];
  return exec(`
    SELECT n.id AS node_id, n.name AS node_name,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY m.clock_offset_ms) AS median_ms,
           COUNT(*)::int AS samples
    FROM skynet.node_metrics m
    JOIN skynet.nodes n ON n.id = m.node_id
    WHERE n.is_active = true
      AND m.clock_offset_ms IS NOT NULL
      AND m.collected_at > NOW() - ($1 || ' minutes')::interval
      ${nodeFilter}
    GROUP BY n.id, n.name
  `, params);
}
