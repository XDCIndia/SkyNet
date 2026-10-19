import { V1_NODES_LIST_SQL } from '@/lib/db/queries/node-metrics';
import { NextRequest, NextResponse } from 'next/server';
import { query, queryOne } from '@/lib/db';
import { authenticateRequest } from '@/lib/auth';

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

    const sql = V1_NODES_LIST_SQL(where, params.length);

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
