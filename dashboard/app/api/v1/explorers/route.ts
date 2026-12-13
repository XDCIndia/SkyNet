/**
 * Explorer Freshness — Issue #703
 *
 * GET /api/v1/explorers → availability, latency, and indexed-height lag of
 * the public XDC explorers (xdcscan + blocksscan) as recorded by the
 * ExplorerWatchdog job in skynet.explorer_watchdog /
 * skynet.explorer_watchdog_history (migration 140). Also returns the lag
 * history behind the dashboard lag-over-time chart. Dashboard read requests
 * are served without an API key, like /api/v1/snapshots.
 *
 * Query params:
 *   ?historyHours=N — lag history window, default 24, clamped to [1, 168].
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  getExplorerEndpoints,
  getExplorerLagHistory,
  getExplorerStates,
  getExplorerThresholds,
} from '@/lib/explorer-watchdog';

function parseHistoryHours(raw: string | null): number {
  const parsed = parseInt(raw ?? '', 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 24;
  return Math.min(parsed, 168);
}

export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const historyHours = parseHistoryHours(request.nextUrl.searchParams.get('historyHours'));
    const [{ rows, storageReady }, history] = await Promise.all([
      getExplorerStates(),
      getExplorerLagHistory(historyHours),
    ]);
    const thresholds = getExplorerThresholds();
    const byExplorer = new Map(rows.map((row) => [row.explorer, row]));

    // Merge stored state with the configured explorers so the panel can
    // render placeholders before the first watchdog cycle completes.
    const explorers = getExplorerEndpoints().map(({ name, url }) => {
      const row = byExplorer.get(name);
      return {
        explorer: name,
        url: row?.url ?? url,
        reachable: row?.reachable ?? null,
        status: row?.status ?? 'unknown',
        latencyMs: row?.latency_ms ?? null,
        latestBlock: row?.latest_block != null ? Number(row.latest_block) : null,
        chainTip: row?.chain_tip != null ? Number(row.chain_tip) : null,
        lagBlocks: row?.lag_blocks != null ? Number(row.lag_blocks) : null,
        checkedAt: row?.checked_at ?? null,
        lastError: row?.last_error ?? null,
      };
    });

    return NextResponse.json({
      success: true,
      data: {
        storageReady,
        thresholds: {
          lagWarnBlocks: thresholds.lagWarnBlocks,
          lagCriticalBlocks: thresholds.lagCriticalBlocks,
        },
        explorers,
        history: history.map((row) => ({
          explorer: row.explorer,
          latencyMs: row.latency_ms,
          lagBlocks: row.lag_blocks != null ? Number(row.lag_blocks) : null,
          checkedAt: row.checked_at,
        })),
        historyHours,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error fetching explorer freshness:', error);
    return NextResponse.json(
      { error: 'Failed to fetch explorer freshness', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
