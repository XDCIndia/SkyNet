import { NextRequest, NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

import { query } from '@/lib/db';
import { resolveNetwork, type XdcNetwork } from '@/lib/rpc';
import { chainIdForNetwork } from '@/lib/chain-id';
import { withCacheMem } from '@/lib/cache';
import {
  computeBenchmarks,
  BENCHMARKS_MODEL_VERSION,
  type BlockSample,
} from '@/lib/benchmarks';

/**
 * Public XDC performance benchmarks — Issue #647
 *
 * GET /api/v1/network/benchmarks?network=mainnet|apothem  (or ?chainId=50|51)
 *
 * Returns realtime TPS, max observed TPS, theoretical TPS, block time
 * (mean + p95) and time-to-finality, computed from the recent ethstats block
 * feed (skynet.stats_blocks) and fleet best/committed heights (skynet.nodes).
 * Public, no auth; cached 15s.
 */

const CACHE_TTL_SECONDS = 15;
const SAMPLE_BLOCKS = 300;

interface BlockRow {
  number: string | number;
  ts: string | number;
  tx_count: string | number | null;
  gas_used: string | number | null;
  gas_limit: string | number | null;
}

async function compute(network: XdcNetwork) {
  const chainId = chainIdForNetwork(network) ?? 50;

  const blocksResult = await query(
    `SELECT DISTINCT ON (number)
       number,
       EXTRACT(EPOCH FROM block_ts)::float AS ts,
       tx_count,
       gas_used,
       gas_limit
     FROM skynet.stats_blocks
     WHERE chain_id = $1 AND block_ts IS NOT NULL
     ORDER BY number DESC, first_seen_at DESC
     LIMIT $2`,
    [chainId, SAMPLE_BLOCKS]
  );

  const blocks: BlockSample[] = blocksResult.rows.map((r: BlockRow) => ({
    number: Number(r.number),
    timestampSec: Number(r.ts),
    txCount: Number(r.tx_count ?? 0),
    gasUsed: Number(r.gas_used ?? 0),
    gasLimit: Number(r.gas_limit ?? 0),
  }));

  const finalityResult = await query(
    `SELECT MAX(block_height) AS best, MAX(last_committed_number) AS committed
     FROM skynet.nodes
     WHERE is_active = true AND chain_id = $1`,
    [chainId]
  );
  const bestRaw = finalityResult.rows[0]?.best;
  const committedRaw = finalityResult.rows[0]?.committed;

  const benchmarks = computeBenchmarks({
    blocks,
    bestBlock: bestRaw != null ? Number(bestRaw) : null,
    lastCommittedBlock: committedRaw != null ? Number(committedRaw) : null,
  });

  return {
    network,
    chainId,
    ...benchmarks,
    modelVersion: BENCHMARKS_MODEL_VERSION,
    computedAt: new Date().toISOString(),
    cacheTtlSeconds: CACHE_TTL_SECONDS,
  };
}

export async function GET(request: NextRequest) {
  const params = new URL(request.url).searchParams;
  // Accept both ?network= and ?chainId= (chainId 51 → apothem, else mainnet).
  const network = resolveNetwork(params.get('network') ?? params.get('chainId'));

  try {
    const data = await withCacheMem(`network:benchmarks:${network}`, CACHE_TTL_SECONDS * 1000, () =>
      compute(network)
    );
    return NextResponse.json(
      { success: true, data },
      {
        status: 200,
        headers: { 'Cache-Control': `public, s-maxage=${CACHE_TTL_SECONDS}` },
      }
    );
  } catch (error: any) {
    console.error(`Error computing network benchmarks (${network}):`, error);
    return NextResponse.json(
      { error: 'Failed to compute network benchmarks', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
