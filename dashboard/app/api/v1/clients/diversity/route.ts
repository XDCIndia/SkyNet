import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { query } from '@/lib/db';
import { withErrorHandling } from '@/lib/errors';
import { withCacheMem, generateCacheKey } from '@/lib/cache';
import { logger, safeForLog } from '@/lib/logger';
import { maskEmbeddedIps } from '@/lib/mask-ip';
import {
  aggregateClientDiversity,
  findSuperminorityRisk,
  type ClientDiversityEntry,
} from '@/lib/clients';
import {
  ALL_NETWORKS_CHAIN_ID,
  fetchDiversityTrend,
  recordDiversitySnapshot,
} from '@/lib/client-diversity-history';
import { STATS_NODES_SQL } from '@/lib/stats-payload';

const DiversityQuerySchema = z.object({
  /** Chain id to scope to; null/absent = all networks. */
  net: z.coerce.number().int().positive().nullable().default(null),
  /** Trend window in days (the snapshots table is daily-grained). */
  days: z.coerce.number().int().min(7).max(365).default(90),
});

// 60 s mem cache: the page polls and every uncached read also refreshes
// today's snapshot rows, so this bounds snapshot writes too.
const DIVERSITY_TTL_MS = 60 * 1000;

interface FleetRow {
  client_type: string | null;
  client_version: string | null;
  /** pg returns BIGINT as string — normalize on read. */
  chain_id: number | string | null;
}

function rowChainId(r: FleetRow): number | null {
  if (r.chain_id === null || r.chain_id === undefined) return null;
  const n = Number(r.chain_id);
  return Number.isFinite(n) ? n : null;
}

/**
 * GET /api/v1/clients/diversity — public client-diversity radar (issue #476).
 *
 * Live distribution + superminority flag from the same v_stats_nodes view
 * that feeds /stats, plus the historical daily-snapshot trend used by the
 * /clients/diversity page. No auth: the payload is aggregate counts only.
 * Client strings are operator-controlled, so versions are IP-masked before
 * aggregation (same treatment as the anon /stats frame, R10).
 *
 * Graceful degradation: a missing v_stats_nodes view yields an empty live
 * distribution; a missing snapshots table (migration 110 not applied) yields
 * an empty trend with snapshotsRecorded=false. Neither fails the request.
 */
async function getHandler(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const params = DiversityQuerySchema.parse({
    // ?? undefined: z.coerce turns an absent (null) param into 0, which would
    // fail the days>=7 validation instead of falling through to the default.
    net: searchParams.get('net') ?? undefined,
    days: searchParams.get('days') ?? undefined,
  });
  const scope = params.net ?? ALL_NETWORKS_CHAIN_ID;

  const cacheKey = generateCacheKey('clients', 'diversity', params);
  const data = await withCacheMem(cacheKey, DIVERSITY_TTL_MS, async () => {
    let rows: FleetRow[] = [];
    try {
      const result = await query(STATS_NODES_SQL);
      rows = result.rows as FleetRow[];
    } catch (error) {
      // Same contract as the /stats SSR snapshot: view missing or DB hiccup
      // degrades to empty data, never a 500.
      logger.warn('client_diversity_nodes_query_failed', {
        error: safeForLog(error instanceof Error ? error.message : String(error)),
      });
    }

    // R10: client strings are node-reported and can embed the node's own IPv4.
    const toEntry = (r: FleetRow): ClientDiversityEntry => ({
      clientType: r.client_type,
      clientVersion: maskEmbeddedIps(r.client_version ?? '') || null,
    });

    const scoped = params.net == null ? rows : rows.filter(r => rowChainId(r) === params.net);
    const groups = aggregateClientDiversity(scoped.map(toEntry));
    const superminority = findSuperminorityRisk(groups);

    // Record today's snapshots: the all-networks aggregate plus one scope per
    // chain seen in the fleet, so history accrues no matter which filter the
    // caller used. Best-effort — pre-migration DBs just skip it.
    const chainIds = new Set<number>();
    for (const r of rows) {
      const id = rowChainId(r);
      if (id != null) chainIds.add(id);
    }
    let snapshotsRecorded = false;
    try {
      snapshotsRecorded = await recordDiversitySnapshot(query, rows.map(toEntry));
      for (const chainId of chainIds) {
        await recordDiversitySnapshot(
          query,
          rows.filter(r => rowChainId(r) === chainId).map(toEntry),
          chainId
        );
      }
    } catch (error) {
      logger.warn('client_diversity_snapshot_failed', {
        error: safeForLog(error instanceof Error ? error.message : String(error)),
      });
    }

    let trend: Awaited<ReturnType<typeof fetchDiversityTrend>> = [];
    try {
      trend = await fetchDiversityTrend(query, params.days, scope);
    } catch (error) {
      // A DB outage (circuit breaker open) must not fail the whole endpoint —
      // live distribution above already degraded to empty; the trend does too.
      logger.warn('client_diversity_trend_failed', {
        error: safeForLog(error instanceof Error ? error.message : String(error)),
      });
    }

    return {
      scope: { chainId: params.net, days: params.days },
      chains: Array.from(chainIds).sort((a, b) => a - b),
      total: scoped.length,
      groups,
      superminority,
      trend,
      snapshotsRecorded,
      generatedAt: new Date().toISOString(),
    };
  });

  return NextResponse.json({ success: true, data });
}

export const GET = withErrorHandling(getHandler);
