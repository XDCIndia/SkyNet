import { NextRequest, NextResponse } from 'next/server';
import { query, queryOne } from '@/lib/db';
import { authenticateRequest } from '@/lib/auth';
import { HOST_TELEMETRY_SQL } from '@/lib/node-metrics-stream';

// Hits Postgres at request time — must never be pre-rendered at build.
export const dynamic = 'force-dynamic';

/**
 * Strip sensitive fields from row for unauthenticated responses.
 * Unauthenticated callers see only public-safe fields.
 */
function filterPublicFields(row: any): any {
  const {
    // Sensitive fields to strip from unauthenticated responses
    coinbase,
    fingerprint,
    startup_params,
    ipv4,
    enode,
    agent_key,
    api_key,
    email,
    telegram,
    last_restart,
    os_info,
    os_type,
    os_release,
    os_arch,
    kernel_version,
    db_engine,
    db_pool_size,
    db_timeout,
    state_scheme,
    storage_type,
    docker_image,
    // Keep everything else
    ...publicFields
  } = row;

  return {
    ...publicFields,
    // Explicitly include only public-safe fields (Belt and suspenders: already omitted above, but explicit is clear)
  };
}

export async function GET(request: NextRequest) {
  try {
    // Check authentication
    const auth = await authenticateRequest(request);
    const isAuthenticated = auth.valid;

    const { searchParams } = new URL(request.url);
    // #139 — pagination: cap limit at 200, default 50; offset defaults to 0
    const limit   = Math.min(Math.max(1, parseInt(searchParams.get('limit')  || '50',  10)), 200);
    const offset  = Math.max(0,                parseInt(searchParams.get('offset') || '0',   10));
    const network = searchParams.get('network');

    const params: any[] = [];
    let where = 'WHERE n.is_active = true';
    if (network) {
      params.push(network);
      where += ` AND n.network = $${params.length}`;
    }

    // Count query for pagination metadata
    const countSql = `SELECT COUNT(*) AS total FROM skynet.nodes n ${where}`;
    const countResult = await queryOne<{ total: string }>(countSql, params);
    const total = parseInt(countResult?.total || '0', 10);

    params.push(limit);
    params.push(offset);

    const sql = `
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
        n.sync_target_block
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
      ORDER BY n.last_heartbeat DESC NULLS LAST
      LIMIT $${params.length - 1}
      OFFSET $${params.length}
    `;

    const result = await query(sql, params);

    // Map rows and apply field filtering based on auth status
    const nodes = result.rows.map((row: any) => {
      // Transform snake_case to camelCase for sync timestamps
      const transformed = {
        ...row,
        syncStartedAt: row.sync_started_at,
        syncCompletedAt: row.sync_completed_at,
        syncDurationSeconds: row.sync_duration_seconds,
        syncStartBlock: row.sync_start_block,
        syncTargetBlock: row.sync_target_block,
      };

      // Strip sensitive fields for unauthenticated requests
      if (!isAuthenticated) {
        return filterPublicFields(transformed);
      }

      return transformed;
    });

    return NextResponse.json({
      success: true,
      nodes,
      pagination: { total, limit, offset, hasMore: offset + nodes.length < total },
    });
  } catch (error: any) {
    console.error('Nodes error:', error.message);
    return NextResponse.json(
      { success: false, error: error.message },
      { status: 500 }
    );
  }
}
