/**
 * Oracle / Price-Feed Deviation — Issue #753
 *
 * GET /api/v1/oracles → per-asset price-feed state recorded by the
 * OracleDeviationMonitor job in skynet.price_feed_sources /
 * skynet.price_deviation_history (migration 162): latest price per source,
 * cross-source deviation and peg drift from the latest history sample, plus
 * the deviation-over-time history. Dashboard read requests are served
 * without an API key, like /api/v1/explorers.
 *
 * Query params:
 *   ?historyHours=N — deviation history window, default 24, clamped to [1, 168].
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  getDeviationHistory,
  getDeviationThresholds,
  getPriceFeedStates,
  getWatchedAssets,
} from '@/lib/oracle-deviation';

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
      getPriceFeedStates(),
      getDeviationHistory(historyHours),
    ]);
    const thresholds = getDeviationThresholds();

    // Latest assessment per asset = newest history sample.
    const latestByAsset = new Map<string, (typeof history)[number]>();
    for (const row of history) {
      latestByAsset.set(row.asset, row);
    }

    // Merge stored source state with the configured watch list so the panel
    // can render placeholders before the first monitor cycle completes.
    const sourcesByAsset = new Map<string, typeof rows>();
    for (const row of rows) {
      const list = sourcesByAsset.get(row.asset) ?? [];
      list.push(row);
      sourcesByAsset.set(row.asset, list);
    }

    const assets = getWatchedAssets().map((asset) => {
      const latest = latestByAsset.get(asset.symbol);
      return {
        symbol: asset.symbol,
        pegUsd: asset.pegUsd,
        status: latest?.status ?? 'unknown',
        referencePrice: latest?.reference_price != null ? Number(latest.reference_price) : null,
        maxDeviationPct: latest?.max_deviation_pct != null ? Number(latest.max_deviation_pct) : null,
        depegPct: latest?.depeg_pct != null ? Number(latest.depeg_pct) : null,
        checkedAt: latest?.checked_at ?? null,
        sources: asset.sources.map((source) => {
          const row = (sourcesByAsset.get(asset.symbol) ?? []).find((r) => r.source === source.name);
          return {
            source: source.name,
            kind: row?.kind ?? source.kind,
            price: row?.price != null ? Number(row.price) : null,
            reachable: row?.reachable ?? null,
            latencyMs: row?.latency_ms ?? null,
            fetchedAt: row?.fetched_at ?? null,
            lastError: row?.last_error ?? null,
          };
        }),
      };
    });

    return NextResponse.json({
      success: true,
      data: {
        storageReady,
        thresholds: {
          deviationWarnPct: thresholds.warnPct,
          deviationCriticalPct: thresholds.criticalPct,
        },
        assets,
        history: history.map((row) => ({
          asset: row.asset,
          referencePrice: row.reference_price != null ? Number(row.reference_price) : null,
          maxDeviationPct: row.max_deviation_pct != null ? Number(row.max_deviation_pct) : null,
          depegPct: row.depeg_pct != null ? Number(row.depeg_pct) : null,
          status: row.status,
          checkedAt: row.checked_at,
        })),
        historyHours,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error fetching price-feed deviation state:', error);
    return NextResponse.json(
      { error: 'Failed to fetch price-feed deviation state', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
