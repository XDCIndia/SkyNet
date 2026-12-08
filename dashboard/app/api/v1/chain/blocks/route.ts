import { NextRequest, NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

import { getChainConfig, hasRegistryEntry } from '@/lib/chains';
import { queryChainBlocks } from '@/lib/chain-indexer';
import { beaconUrlForChain } from '@/lib/beacon-size';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

/**
 * GET /api/v1/chain/blocks?chainId=&limit=
 *
 * Newest-first indexed blocks with EL size (size_bytes) and CL size
 * (cl_size_bytes, SSZ of the signed beacon block). NULL = not measured;
 * `beaconConfigured` tells the UI which tooltip to show. Issue #1267.
 */
export async function GET(request: NextRequest) {
  const params = new URL(request.url).searchParams;
  const chainIdStr = params.get('chainId');
  if (!chainIdStr || !Number.isInteger(Number(chainIdStr)) || Number(chainIdStr) <= 0) {
    return NextResponse.json({ error: 'Missing or invalid chainId', code: 'BAD_PARAM' }, { status: 400 });
  }
  const chainId = Number(chainIdStr);
  if (!hasRegistryEntry(chainId)) {
    return NextResponse.json({ error: 'Unknown chainId', code: 'UNKNOWN_CHAIN_ID' }, { status: 400 });
  }
  const limitRaw = Number(params.get('limit') ?? String(DEFAULT_LIMIT)) || DEFAULT_LIMIT;
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(limitRaw)));

  try {
    const { rows, storageReady } = await queryChainBlocks(chainId, limit);
    return NextResponse.json({
      success: true,
      data: {
        chainId,
        symbol: getChainConfig(chainId).symbol,
        storageReady,
        beaconConfigured: beaconUrlForChain(chainId) !== null,
        count: rows.length,
        blocks: rows.map((r) => ({
          number: Number(r.number),
          hash: r.hash,
          timestamp: r.timestamp instanceof Date ? r.timestamp.toISOString() : r.timestamp ?? null,
          miner: r.miner ?? null,
          txCount: num(r.tx_count),
          gasUsed: r.gas_used ?? null,
          gasLimit: r.gas_limit ?? null,
          blobCount: num(r.blob_count),
          extraData: r.extra_data ?? null,
          slot: num(r.slot),
          elSizeBytes: num(r.size_bytes),
          clSizeBytes: num(r.cl_size_bytes),
        })),
        timestamp: new Date().toISOString(),
      },
    });
  } catch {
    return NextResponse.json({ error: 'Failed to load blocks', code: 'INTERNAL' }, { status: 500 });
  }
}
