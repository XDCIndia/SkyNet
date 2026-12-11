/**
 * Explorer Canonical-Head Cross-Validation + Indexed-Data Integrity — Issue #683
 *
 * GET /api/v1/explorers/integrity → per-explorer canonical-head comparison
 * against SkyNet's reference RPC plus the recent indexed-data integrity
 * audit runs, as recorded by the ExplorerIntegrityMonitor job in
 * skynet.explorer_head_checks / skynet.explorer_integrity_runs
 * (migration 189). Dashboard read requests are served without an API key,
 * like /api/v1/explorers.
 *
 * Query params:
 *   ?limit=N — audit runs returned, default 50, clamped to [1, 200].
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { getExplorerEndpoints } from '@/lib/explorer-watchdog';
import {
  getHeadCheckStates,
  getIntegrityConfig,
  getIntegrityRuns,
} from '@/lib/explorer-integrity';

function parseLimit(raw: string | null): number {
  const parsed = parseInt(raw ?? '', 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 50;
  return Math.min(parsed, 200);
}

export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const limit = parseLimit(request.nextUrl.searchParams.get('limit'));
    const [{ rows, storageReady }, runs] = await Promise.all([
      getHeadCheckStates(),
      getIntegrityRuns(limit),
    ]);
    const config = getIntegrityConfig();
    const byExplorer = new Map(rows.map((row) => [row.explorer, row]));

    // Merge stored state with the configured explorers so the panel can
    // render placeholders before the first monitor cycle completes.
    const headChecks = getExplorerEndpoints().map(({ name, url }) => {
      const row = byExplorer.get(name);
      return {
        explorer: name,
        url,
        status: row?.status ?? 'unknown',
        referenceHeight: row?.reference_height != null ? Number(row.reference_height) : null,
        explorerHash: row?.explorer_hash ?? null,
        referenceHash: row?.reference_hash ?? null,
        latencyMs: row?.latency_ms ?? null,
        checkedAt: row?.checked_at ?? null,
        lastError: row?.last_error ?? null,
      };
    });

    return NextResponse.json({
      success: true,
      data: {
        storageReady,
        config: {
          confirmations: config.confirmations,
          sampleSize: config.sampleSize,
          windowBlocks: config.windowBlocks,
        },
        headChecks,
        runs: runs.map((row) => ({
          id: Number(row.id),
          explorer: row.explorer,
          windowFrom: row.window_from != null ? Number(row.window_from) : null,
          windowTo: row.window_to != null ? Number(row.window_to) : null,
          sampled: row.sampled,
          mismatches: row.mismatches,
          status: row.status,
          details: row.details,
          checkedAt: row.checked_at,
        })),
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error fetching explorer integrity:', error);
    return NextResponse.json(
      { error: 'Failed to fetch explorer integrity', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
