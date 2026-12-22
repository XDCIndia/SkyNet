import { NextRequest, NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

import { isKnownChainId } from '@/lib/chains';
import { rpcCallForChain } from '@/lib/rpc';
import { parseQcFromExtraData, ECDSA_SIG, HYBRID_SIG } from '@/lib/qc-extra-data';

/** Byte length of a 0x-hex string, or null when it is absent or not whole-byte hex. */
const hexLen = (h: unknown): number | null =>
  typeof h === 'string' && /^0x([0-9a-fA-F]{2})*$/.test(h) && h.length > 2 ? (h.length - 2) / 2 : null;

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;

/**
 * GET /api/v1/chain/block?chainId=&number=&offset=&limit=
 *
 * Returns block header facts plus a page of transaction hashes.
 * - 400 on unknown chainId or missing/invalid block number.
 * - limit is capped at 500; default 100.
 * - Derived TPS = txCount / gap (seconds between this block and parent).
 *
 * XDPoS V2 chains also get `qc` (the quorum certificate in extraData; it certifies
 * the parent block) and `sealBytes` / `sealKind` (the header seal: 65 B ECDSA, or
 * 3,374 B ECDSA + ML-DSA-65). Both are null on chains that carry neither.
 *
 * Issue #1217.
 */
export async function GET(request: NextRequest) {
  const params = new URL(request.url).searchParams;

  const chainIdStr = params.get('chainId');
  const numberStr = params.get('number');
  const offset = Math.max(0, Number(params.get('offset') ?? '0') || 0);
  const limitRaw = Number(params.get('limit') ?? String(DEFAULT_LIMIT)) || DEFAULT_LIMIT;
  const limit = Math.min(MAX_LIMIT, Math.max(1, limitRaw));

  if (!chainIdStr || !Number.isInteger(Number(chainIdStr)) || Number(chainIdStr) <= 0) {
    return NextResponse.json({ error: 'Missing or invalid chainId', code: 'BAD_PARAM' }, { status: 400 });
  }
  const chainId = Number(chainIdStr);

  if (!(await isKnownChainId(chainId))) {
    return NextResponse.json({ error: 'Unknown chainId', code: 'UNKNOWN_CHAIN_ID' }, { status: 400 });
  }

  if (!numberStr || !Number.isInteger(Number(numberStr)) || Number(numberStr) < 0) {
    return NextResponse.json({ error: 'Missing or invalid block number', code: 'BAD_PARAM' }, { status: 400 });
  }
  const blockNumber = Number(numberStr);
  const blockHex = `0x${blockNumber.toString(16)}`;

  try {
    // Fetch the block with full transaction objects so we have hashes.
    const block = await rpcCallForChain(chainId, 'eth_getBlockByNumber', [blockHex, false], { guarded: true }) as any;
    if (!block) {
      return NextResponse.json({ error: 'Block not found', code: 'NOT_FOUND' }, { status: 404 });
    }

    const timestamp = Number(block.timestamp);
    const txHashes: string[] = Array.isArray(block.transactions) ? block.transactions : [];
    const txCount = txHashes.length;

    // Fetch parent to compute gap.
    let parentTimestamp: number | null = null;
    let gap: number | null = null;
    if (block.parentHash && block.parentHash !== '0x0000000000000000000000000000000000000000000000000000000000000000') {
      try {
        const parent = await rpcCallForChain(chainId, 'eth_getBlockByHash', [block.parentHash, false], { guarded: true }) as any;
        if (parent) {
          parentTimestamp = Number(parent.timestamp);
          gap = timestamp - parentTimestamp;
        }
      } catch {
        // gap stays null — not fatal
      }
    }

    const derivedTps = gap != null && gap > 0 ? txCount / gap : null;

    // Same qc object as /api/v1/chain/blocks, plus the seal size.
    const qcInfo = parseQcFromExtraData(block.extraData);
    const qc = qcInfo && { certifies: qcInfo.certifies, signatures: qcInfo.signatures, sigBytes: qcInfo.sigLens[0] ?? null, kind: qcInfo.kind };
    const sealBytes = hexLen(block.validator);
    const sealKind = sealBytes === null ? null : sealBytes === ECDSA_SIG ? 'ecdsa' : sealBytes === HYBRID_SIG ? 'hybrid' : 'unknown';

    // Page the tx hash list.
    const pageHashes = txHashes.slice(offset, offset + limit);

    return NextResponse.json({
      success: true,
      data: {
        number: blockNumber,
        hash: block.hash,
        parentHash: block.parentHash,
        timestamp,
        parentTimestamp,
        gap,
        txCount,
        gasUsed: block.gasUsed ? Number(block.gasUsed) : null,
        gasLimit: block.gasLimit ? Number(block.gasLimit) : null,
        miner: block.miner ?? null,
        qc,
        sealBytes,
        sealKind,
        derivedTps,
        txHashes: pageHashes,
        txTotal: txCount,
        offset,
        limit,
      },
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message ?? 'RPC error', code: 'RPC_ERROR' }, { status: 502 });
  }
}
