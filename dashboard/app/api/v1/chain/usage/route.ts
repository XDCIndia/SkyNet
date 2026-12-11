/**
 * Chain Usage Rollups API — Issue #671
 *
 * GET /api/v1/chain/usage → daily/weekly/monthly active- and new-address
 * rollups per chain, recomputed by the ChainUsageRollups background job
 * from the indexed chain data into skynet.chain_usage_rollups (migration
 * 201). Dashboard read requests are served without an API key, like
 * /api/v1/chain/events.
 *
 * Query params:
 *   ?chain_id=50        — filter by chain (50 mainnet, 51 apothem)
 *   ?period=day|week|month — bucket granularity, default day
 *   ?from=YYYY-MM-DD    — inclusive bucket-start lower bound
 *   ?to=YYYY-MM-DD      — inclusive bucket-start upper bound
 *   ?limit=N            — rows returned, default 90, clamped to [1, 1000]
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  getChainUsageRollups,
  USAGE_ROLLUP_PERIODS,
  type ChainUsageFilters,
  type UsageRollupPeriod,
} from '@/lib/chain-usage-rollups';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

function parseOptionalInt(raw: string | null): number | null {
  if (raw == null) return null;
  const parsed = parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function parseLimit(raw: string | null): number {
  const parsed = parseInt(raw ?? '', 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 90;
  return Math.min(parsed, 1000);
}

function rowToRollup(r: any) {
  return {
    chainId: Number(r.chain_id),
    period: r.period,
    periodStart: r.period_start,
    activeAddresses: Number(r.active_addresses),
    newAddresses: Number(r.new_addresses),
    txCount: Number(r.tx_count),
    computedAt: r.computed_at,
  };
}

export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const p = request.nextUrl.searchParams;

    let period: UsageRollupPeriod = 'day';
    const rawPeriod = p.get('period');
    if (rawPeriod != null) {
      if (!(USAGE_ROLLUP_PERIODS as readonly string[]).includes(rawPeriod)) {
        return NextResponse.json(
          { error: 'Invalid period (expected day, week or month)', code: 'BAD_REQUEST' },
          { status: 400 }
        );
      }
      period = rawPeriod as UsageRollupPeriod;
    }

    const filters: ChainUsageFilters = { period, limit: parseLimit(p.get('limit')) };

    const chainId = parseOptionalInt(p.get('chain_id'));
    if (p.get('chain_id') != null && chainId === null) {
      return NextResponse.json(
        { error: 'Invalid chain_id', code: 'BAD_REQUEST' },
        { status: 400 }
      );
    }
    if (chainId !== null) filters.chainId = chainId;

    for (const key of ['from', 'to'] as const) {
      const value = p.get(key);
      if (value != null) {
        if (!DATE.test(value)) {
          return NextResponse.json(
            { error: `Invalid ${key} (expected YYYY-MM-DD)`, code: 'BAD_REQUEST' },
            { status: 400 }
          );
        }
        filters[key] = value;
      }
    }

    const { rows, storageReady } = await getChainUsageRollups(filters);

    return NextResponse.json({
      success: true,
      data: {
        storageReady,
        period,
        count: rows.length,
        rollups: rows.map(rowToRollup),
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error fetching chain usage rollups:', error);
    return NextResponse.json(
      { error: 'Failed to fetch chain usage rollups', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
