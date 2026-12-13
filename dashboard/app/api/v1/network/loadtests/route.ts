import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest, requirePermission } from '@/lib/auth';
import {
  validateRunResult,
  runInsertParams,
  rowToStoredRun,
  INSERT_RUN_SQL,
} from '@/lib/rpc-loadtest';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/network/loadtests
 * POST /api/v1/network/loadtests
 *
 * RPC load-testing harness result store (Issue #754).
 *
 * POST ingests one finished run (schema "rpc-loadtest-result/v1", emitted by
 * scripts/rpc-loadtest.mjs or any compatible runner) and requires a Bearer
 * token. Only aggregates are persisted (migration 164,
 * skynet.rpc_loadtest_runs) — raw per-request sample streams are dropped at
 * validation time.
 *
 * GET lists recent ingested runs, newest first. Query params:
 *   scenario — exact scenarioId filter (e.g. read-heavy)
 *   endpoint — exact endpoint URL filter
 *   limit    — rows to return, 1–100 (default 20)
 *
 * Degrades gracefully: when migration 164 has not been applied, GET answers
 * with `runs: [], persisted: false` and POST with a 503.
 */

const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 20;

function tableMissing(err: any): boolean {
  return err?.code === '42P01' || err?.message?.includes('does not exist');
}

export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { searchParams } = new URL(request.url);
    const scenario = searchParams.get('scenario');
    const endpoint = searchParams.get('endpoint');

    let limit = DEFAULT_LIMIT;
    const limitParam = searchParams.get('limit');
    if (limitParam !== null) {
      const parsed = Number.parseInt(limitParam, 10);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_LIMIT) {
        return NextResponse.json(
          { success: false, error: `Invalid limit. Allowed: 1-${MAX_LIMIT}` },
          { status: 400 }
        );
      }
      limit = parsed;
    }

    if (endpoint !== null) {
      try {
        const u = new URL(endpoint);
        if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('bad scheme');
      } catch {
        return NextResponse.json(
          { success: false, error: 'Invalid endpoint URL' },
          { status: 400 }
        );
      }
    }

    const conditions: string[] = [];
    const params: unknown[] = [];
    if (scenario) {
      params.push(scenario);
      conditions.push(`scenario_id = $${params.length}`);
    }
    if (endpoint) {
      params.push(endpoint);
      conditions.push(`endpoint_url = $${params.length}`);
    }
    params.push(limit);

    let rows: any[] = [];
    try {
      rows = await queryAll(
        `SELECT id, scenario_id, scenario_version, seed, endpoint_url, region,
                started_at, duration_ms, total_requests, concurrency,
                ok_count, error_count, throughput_rps,
                latency_p50_ms, latency_p95_ms, latency_p99_ms, summary
           FROM skynet.rpc_loadtest_runs
           ${conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''}
          ORDER BY started_at DESC
          LIMIT $${params.length}`,
        params
      );
    } catch (err: any) {
      if (tableMissing(err)) {
        return NextResponse.json({
          success: true,
          data: { runs: [], persisted: false },
          timestamp: new Date().toISOString(),
        });
      }
      throw err;
    }

    return NextResponse.json({
      success: true,
      data: { runs: rows.map(rowToStoredRun), persisted: true },
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('Error listing RPC load-test runs:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to list RPC load-test runs' },
      { status: 500 }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    const denied = requirePermission(auth, 'admin');
    if (denied) return denied;

    let body: any;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { success: false, error: 'Invalid JSON body' },
        { status: 400 }
      );
    }

    const validation = validateRunResult(body ?? {});
    if (!validation.valid || !validation.result) {
      return NextResponse.json(
        { success: false, error: 'Invalid run result', details: validation.errors },
        { status: 400 }
      );
    }

    let inserted: any[];
    try {
      inserted = await queryAll(INSERT_RUN_SQL, runInsertParams(validation.result));
    } catch (err: any) {
      if (tableMissing(err)) {
        return NextResponse.json(
          {
            success: false,
            error: 'Load-test store unavailable — migration 164 not applied yet',
            persisted: false,
          },
          { status: 503 }
        );
      }
      throw err;
    }

    const id = Number(inserted?.[0]?.id ?? 0) || null;
    return NextResponse.json({
      success: true,
      data: { id, persisted: true },
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error('Error ingesting RPC load-test run:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to ingest RPC load-test run' },
      { status: 500 }
    );
  }
}
