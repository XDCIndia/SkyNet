/**
 * Snapshot Freshness — Issue #728
 *
 * GET /api/v1/snapshots → freshness state of the official XDC snapshot
 * endpoints (mainnet + Apothem) as recorded by the SnapshotWatchdog job in
 * skynet.snapshot_watchdog (migration 138). Dashboard read requests are
 * served without an API key, like /api/v1/network/rpc-health.
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { getSnapshotEndpoints, getSnapshotStates, getSnapshotThresholds } from '@/lib/snapshot-watchdog';

export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { rows, storageReady } = await getSnapshotStates();
    const thresholds = getSnapshotThresholds();
    const byEndpoint = new Map(rows.map((row) => [row.endpoint, row]));
    const nowMs = Date.now();

    // Merge stored state with the configured endpoints so the panel can
    // render placeholders before the first watchdog cycle completes.
    const endpoints = getSnapshotEndpoints().map(({ name, url }) => {
      const row = byEndpoint.get(name);
      const lastModifiedAt = row?.last_modified_at ?? null;
      const lastModifiedMs = lastModifiedAt ? Date.parse(lastModifiedAt) : null;
      return {
        endpoint: name,
        url: row?.url ?? url,
        reachable: row?.reachable ?? null,
        status: row?.status ?? 'unknown',
        lastModifiedAt,
        ageSeconds:
          lastModifiedMs !== null && lastModifiedMs <= nowMs
            ? Math.floor((nowMs - lastModifiedMs) / 1000)
            : null,
        sizeBytes: row?.size_bytes != null ? Number(row.size_bytes) : null,
        previousSizeBytes: row?.previous_size_bytes != null ? Number(row.previous_size_bytes) : null,
        checkedAt: row?.checked_at ?? null,
        lastError: row?.last_error ?? null,
      };
    });

    return NextResponse.json({
      success: true,
      data: {
        storageReady,
        thresholds: {
          staleWarnSeconds: thresholds.staleWarnSeconds,
          staleCriticalSeconds: thresholds.staleCriticalSeconds,
        },
        endpoints,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error fetching snapshot freshness:', error);
    return NextResponse.json(
      { error: 'Failed to fetch snapshot freshness', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
