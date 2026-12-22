import { NextRequest, NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

import { query } from '@/lib/db';
import { withCacheMem } from '@/lib/cache';
import { isKnownChainId, getChainConfig } from '@/lib/chains';
import {
  computeBenchmarks,
  BENCHMARKS_MODEL_VERSION,
  type BlockSample,
} from '@/lib/benchmarks';
import { getTpsRecords } from '@/lib/tps-records';

/**
 * Public XDC performance benchmarks — Issue #647, extended #1206.
 *
 * GET /api/v1/network/benchmarks?chainId=<id>
 *   (also accepts ?network=mainnet|apothem for backwards compat)
 *
 * #1206 (T1): accepts any chainId registered in lib/chains.ts; returns HTTP
 * 400 for unknown chainIds; never silently falls back to chain 50.
 *
 * #1206 (T3/T4): response extended with persisted TPS records from
 * skynet.tps_records: maxTps {value, block, time}, sustainedTps30/150
 * {value, fromBlock, toBlock}, theoreticalTpsFromGasLimit.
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

/** Resolve ?chainId= / ?network= to a numeric chain id, or null for unknown. */
function resolveChainId(params: URLSearchParams): number | null {
  const chainIdParam = params.get('chainId');
  const networkParam = params.get('network');

  // Numeric chainId takes priority.
  if (chainIdParam != null) {
    const n = Number(chainIdParam);
    if (!Number.isInteger(n) || n <= 0) return null;
    return n;
  }

  // Legacy ?network= mapping (backwards compat).
  if (networkParam != null) {
    const norm = networkParam.toLowerCase();
    if (norm === 'mainnet') return 50;
    if (norm === 'apothem' || norm === 'testnet') return 51;
    // Numeric string passed as ?network=
    const n = Number(norm);
    if (Number.isInteger(n) && n > 0) return n;
    return null;
  }

  // Default to mainnet for requests with no param at all (backwards compat).
  return 50;
}

async function compute(chainId: number) {
  const cfg = getChainConfig(chainId);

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

  // #1206: persisted TPS records (null when the table has no row yet for this chain).
  const tpsRows = await getTpsRecords(chainId).catch(() => []);
  const blockRec = tpsRows.find((r) => r.kind === 'block') ?? null;
  const w30Rec = tpsRows.find((r) => r.kind === 'window30') ?? null;
  const w150Rec = tpsRows.find((r) => r.kind === 'window150') ?? null;

  return {
    network: cfg.network,
    chainId,
    ...benchmarks,
    // #1206 T3: max single-block TPS with block number and timestamp.
    maxTps: blockRec
      ? { value: blockRec.tps, block: blockRec.blockFrom, time: blockRec.blockTs?.toISOString() ?? null }
      : null,
    // #1206 T4: sustained 30-block and 150-block window peaks.
    sustainedTps30: w30Rec
      ? { value: w30Rec.tps, fromBlock: w30Rec.blockFrom, toBlock: w30Rec.blockTo }
      : null,
    sustainedTps150: w150Rec
      ? { value: w150Rec.tps, fromBlock: w150Rec.blockFrom, toBlock: w150Rec.blockTo }
      : null,
    modelVersion: BENCHMARKS_MODEL_VERSION,
    computedAt: new Date().toISOString(),
    cacheTtlSeconds: CACHE_TTL_SECONDS,
  };
}

export async function GET(request: NextRequest) {
  const params = new URL(request.url).searchParams;
  const chainId = resolveChainId(params);

  // #1206 T1: return 400 for any chainId not registered in lib/chains.ts.
  if (chainId === null || !(await isKnownChainId(chainId))) {
    return NextResponse.json(
      { error: 'Unknown chainId. Must be a chainId registered in lib/chains.ts.', code: 'UNKNOWN_CHAIN_ID' },
      { status: 400 }
    );
  }

  try {
    const data = await withCacheMem(
      `network:benchmarks:${chainId}`,
      CACHE_TTL_SECONDS * 1000,
      () => compute(chainId)
    );
    return NextResponse.json(
      { success: true, data },
      {
        status: 200,
        headers: { 'Cache-Control': `public, s-maxage=${CACHE_TTL_SECONDS}` },
      }
    );
  } catch (error: any) {
    console.error(`Error computing network benchmarks (chainId=${chainId}):`, error);
    return NextResponse.json(
      { error: 'Failed to compute network benchmarks', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
