/**
 * Fleet Log Search — Issue #700
 *
 * GET /api/v1/fleet/logs — centralized, fleet-wide search over the log lines
 * shipped by node agents (POST /api/v1/logs/ingest → skynet.node_logs).
 *
 * Query params:
 *   q       — case-insensitive substring match on the log line
 *   level   — TRACE | DEBUG | INFO | WARN | ERROR
 *   nodeId  — restrict to one node (UUID)
 *   from/to — ISO-8601 bounds on collected_at (receipt time)
 *   before  — keyset cursor from a previous response's nextBefore
 *   limit   — page size (default 100, max 500)
 *
 * Degrades gracefully: when migration 126/182 has not been applied the
 * `available` flag is false and the list is empty.
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { queryAll } from '@/lib/db';
import {
  isMissingLogTable,
  searchFleetLogs,
  LOG_LEVELS,
  MAX_SEARCH_LIMIT,
  type LogLevel,
} from '@/lib/log-store';
import { logger } from '@/lib/logger';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function badRequest(message: string): NextResponse {
  return NextResponse.json({ error: message, code: 'BAD_REQUEST' }, { status: 400 });
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { searchParams } = new URL(request.url);

    const q = searchParams.get('q') ?? undefined;
    if (q && q.length > 200) {
      return badRequest('q must be at most 200 characters');
    }

    const levelParam = searchParams.get('level');
    let level: LogLevel | undefined;
    if (levelParam) {
      if (!(LOG_LEVELS as readonly string[]).includes(levelParam)) {
        return badRequest(`level must be one of ${LOG_LEVELS.join(', ')}`);
      }
      level = levelParam as LogLevel;
    }

    const nodeId = searchParams.get('nodeId') ?? undefined;
    if (nodeId && !UUID_REGEX.test(nodeId)) {
      return badRequest('nodeId must be a valid UUID');
    }

    const from = searchParams.get('from') ?? undefined;
    const to = searchParams.get('to') ?? undefined;
    for (const [name, value] of [['from', from], ['to', to]] as const) {
      if (value && Number.isNaN(Date.parse(value))) {
        return badRequest(`${name} must be a valid ISO-8601 timestamp`);
      }
    }

    const before = searchParams.get('before') ?? undefined;
    if (before) {
      const sep = before.indexOf('|');
      if (sep <= 0 || Number.isNaN(Date.parse(before.slice(0, sep)))) {
        return badRequest('before must be a cursor returned as nextBefore by a previous response');
      }
    }

    const limitParam = searchParams.get('limit');
    let limit: number | undefined;
    if (limitParam !== null) {
      limit = Number(limitParam);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) {
        return badRequest(`limit must be an integer between 1 and ${MAX_SEARCH_LIMIT}`);
      }
    }

    let available = true;
    let result = { logs: [], nextBefore: null } as Awaited<ReturnType<typeof searchFleetLogs>>;
    try {
      result = await searchFleetLogs(queryAll, { q, level, nodeId, from, to, before, limit });
    } catch (err: any) {
      if (!isMissingLogTable(err)) throw err;
      available = false;
    }

    return NextResponse.json({
      success: true,
      data: {
        available,
        count: result.logs.length,
        nextBefore: result.nextBefore,
        next_cursor: result.nextBefore,
        logs: result.logs,
      },
    });
  } catch (error: any) {
    logger.error('[fleet/logs] GET error', {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'Failed to search fleet logs', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
