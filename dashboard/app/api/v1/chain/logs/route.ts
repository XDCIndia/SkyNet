/**
 * Chain Logs API — Issue #679
 *
 * GET /api/v1/chain/logs → raw logs stored by the ChainIndexer job in
 * skynet.chain_logs (migration 199) for registered contracts, including the
 * ABI-decoded payload when topic0 matched a registered event signature.
 * Dashboard read requests are served without an API key, like
 * /api/v1/explorers/integrity.
 *
 * Query params:
 *   ?chain_id=50        — filter by chain (50 mainnet, 51 apothem)
 *   ?address=0x…        — filter by emitting contract
 *   ?tx_hash=0x…        — filter by transaction
 *   ?from_block=N&to_block=N — block range
 *   ?limit=N            — rows returned, default 50, clamped to [1, 500]
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { queryChainLogs, type ChainLogFilters } from '@/lib/chain-indexer';

const HEX_32_BYTES = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function parseOptionalInt(raw: string | null): number | null {
  if (raw == null) return null;
  const parsed = parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function parseLimit(raw: string | null): number {
  const parsed = parseInt(raw ?? '', 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 50;
  return Math.min(parsed, 500);
}

function rowToLog(r: any) {
  let decoded: unknown = null;
  try {
    decoded = typeof r.decoded === 'string' ? JSON.parse(r.decoded) : r.decoded;
  } catch {
    decoded = null;
  }
  return {
    chainId: Number(r.chain_id),
    txHash: r.tx_hash,
    logIndex: Number(r.log_index),
    blockNumber: Number(r.block_number),
    address: r.address,
    topics: [r.topic0, r.topic1, r.topic2, r.topic3].filter((t) => t != null),
    data: r.data,
    eventName: r.event_name ?? null,
    decoded,
    indexedAt: r.indexed_at,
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
    const filters: ChainLogFilters = { limit: parseLimit(p.get('limit')) };

    const chainId = parseOptionalInt(p.get('chain_id'));
    if (p.get('chain_id') != null && chainId === null) {
      return NextResponse.json(
        { error: 'Invalid chain_id', code: 'BAD_REQUEST' },
        { status: 400 }
      );
    }
    if (chainId !== null) filters.chainId = chainId;

    const address = p.get('address');
    if (address != null) {
      if (!ADDRESS.test(address)) {
        return NextResponse.json(
          { error: 'Invalid address', code: 'BAD_REQUEST' },
          { status: 400 }
        );
      }
      filters.address = address;
    }

    const txHash = p.get('tx_hash');
    if (txHash != null) {
      if (!HEX_32_BYTES.test(txHash)) {
        return NextResponse.json(
          { error: 'Invalid tx_hash', code: 'BAD_REQUEST' },
          { status: 400 }
        );
      }
      filters.txHash = txHash;
    }

    const fromBlock = parseOptionalInt(p.get('from_block'));
    const toBlock = parseOptionalInt(p.get('to_block'));
    if (fromBlock !== null) filters.fromBlock = fromBlock;
    if (toBlock !== null) filters.toBlock = toBlock;

    const { rows, storageReady } = await queryChainLogs(filters);

    return NextResponse.json({
      success: true,
      data: {
        storageReady,
        count: rows.length,
        logs: rows.map(rowToLog),
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error fetching chain logs:', error);
    return NextResponse.json(
      { error: 'Failed to fetch chain logs', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
