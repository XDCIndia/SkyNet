import { V1_NODES_LIST_SQL, V1_NODES_KEYSET_SQL } from '@/lib/db/queries/node-metrics';
import { NextRequest, NextResponse } from 'next/server';
import { query, queryOne } from '@/lib/db';
import { authenticateRequest } from '@/lib/auth';
import { parseChainIdParam } from '@/lib/validation';
import { getChainConfig } from '@/lib/chains';
import { decodeCursor, buildPage, invalidCursorResponse } from '@/lib/pagination';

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
    // #1192 G5: ?chainId=<id> -> the chain's network name ('mainnet'/'apothem' for
    // 50/51, 'chain-<id>' otherwise). An explicit ?network= wins. A chainId that
    // is present but invalid is a 400, never a silent "all chains".
    const rawChainId = searchParams.get('chainId')?.trim() || null;
    const chainIdParam = rawChainId === null ? null : parseChainIdParam(rawChainId);
    if (rawChainId !== null && chainIdParam === null) {
      return NextResponse.json(
        { success: false, error: 'chainId must be a positive integer within int32 range' },
        { status: 400 }
      );
    }
    const network = searchParams.get('network') ?? (chainIdParam !== null ? getChainConfig(chainIdParam).network : null);
    const rawCursor = searchParams.get('cursor');
    const decoded = rawCursor ? decodeCursor(rawCursor) : null;
    if (rawCursor && !decoded) return invalidCursorResponse();

    const params: any[] = [];
    let where = 'WHERE n.is_active = true';
    if (network) {
      params.push(network);
      where += ` AND n.network = $${params.length}`;
    }

    // Count query for pagination metadata (counts the whole list, not the cursor tail)
    const countSql = `SELECT COUNT(*) AS total FROM skynet.nodes n ${where}`;
    const countResult = await queryOne<{ total: string }>(countSql, params);
    const total = parseInt(countResult?.total || '0', 10);

    // Cursor wins over offset; offset kept for existing callers (#1151)
    let pageOffset = offset;
    if (decoded) {
      const sk = decoded.sortKey === null ? 0 : params.push(decoded.sortKey);
      const idp = params.push(decoded.id);
      where += ` AND ${V1_NODES_KEYSET_SQL(decoded.sortKey, sk, idp)}`;
      pageOffset = 0;
    }

    params.push(limit + 1);
    params.push(pageOffset);

    const sql = V1_NODES_LIST_SQL(where, params.length);

    const result = await query(sql, params);
    const page = buildPage(result.rows, limit, (r: any) => ({ sortKey: r.cursor_key, id: r.id }));

    // Map rows and apply field filtering based on auth status
    const nodes = page.items.map(({ cursor_key: _k, ...row }: any) => {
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
      next_cursor: page.nextCursor,
      pagination: {
        total,
        limit,
        offset: pageOffset,
        hasMore: decoded ? page.hasMore : offset + nodes.length < total,
        next_cursor: page.nextCursor,
      },
    });
  } catch (error: any) {
    console.error('Nodes error:', error.message);
    return NextResponse.json(
      { success: false, error: error.message },
      { status: 500 }
    );
  }
}
