import { NextRequest, NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

import { queryAll } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { resolveNetwork } from '@/lib/rpc';
import { chainIdForNetwork } from '@/lib/chain-id';
import { buildAgeHistogram } from '@/lib/mempool';

/**
 * GET /api/v1/mempool/summary?network=mainnet|apothem
 *
 * Mempool lifecycle overview (#492): open pending/stuck counts, 24h outcomes
 * (mined/dropped), age histogram of open txs, and a sample of the oldest
 * stuck transactions. Backed by skynet.mempool_txs (migration 107), populated
 * by the /api/cron/mempool sampler.
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const network = resolveNetwork(new URL(request.url).searchParams.get('network'));
    const chainId = chainIdForNetwork(network) ?? 50;

    const statusRows = await queryAll<{ status: string; count: string }>(
      `SELECT status, COUNT(*)::text AS count
       FROM skynet.mempool_txs
       WHERE chain_id = $1
         AND (status IN ('pending', 'stuck') OR status_updated_at > NOW() - INTERVAL '24 hours')
       GROUP BY status`,
      [chainId]
    );

    const counts: Record<string, number> = { pending: 0, stuck: 0, mined: 0, dropped: 0 };
    for (const row of statusRows) {
      if (row.status in counts) counts[row.status] = parseInt(row.count, 10) || 0;
    }

    // Ages of currently-open txs for the histogram (bounded: open set is
    // capped at MEMPOOL_MAX_TRACKED per chain by the sampler).
    const ageRows = await queryAll<{ age_ms: number }>(
      `SELECT EXTRACT(EPOCH FROM (NOW() - first_seen_at)) * 1000 AS age_ms
       FROM skynet.mempool_txs
       WHERE chain_id = $1 AND status IN ('pending', 'stuck')`,
      [chainId]
    );
    const histogram = buildAgeHistogram(ageRows.map((r) => Number(r.age_ms)));

    const stuckRows = await queryAll<{
      tx_hash: string;
      nonce: number | null;
      gas_price_wei: string | null;
      age_sec: number;
    }>(
      `SELECT tx_hash, nonce, gas_price_wei::text,
              EXTRACT(EPOCH FROM (NOW() - first_seen_at))::int AS age_sec
       FROM skynet.mempool_txs
       WHERE chain_id = $1 AND status = 'stuck'
       ORDER BY first_seen_at ASC
       LIMIT 10`,
      [chainId]
    );

    const lastSample = await queryAll<{ last_sample_at: string | null }>(
      `SELECT MAX(last_seen_at) AS last_sample_at
       FROM skynet.mempool_txs WHERE chain_id = $1`,
      [chainId]
    );

    return NextResponse.json({
      success: true,
      data: {
        network,
        chainId,
        open: {
          pending: counts.pending,
          stuck: counts.stuck,
        },
        outcomes24h: {
          mined: counts.mined,
          dropped: counts.dropped,
        },
        ageHistogram: histogram.map(({ label, count }) => ({ label, count })),
        oldestStuck: stuckRows.map((r) => ({
          hash: r.tx_hash,
          nonce: r.nonce,
          gasPriceWei: r.gas_price_wei,
          ageSec: r.age_sec,
        })),
        lastSampleAt: lastSample[0]?.last_sample_at ?? null,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('[Mempool Summary] Error:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch mempool summary' },
      { status: 500 }
    );
  }
}
