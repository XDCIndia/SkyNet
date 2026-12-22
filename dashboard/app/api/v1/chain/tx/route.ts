import { NextRequest, NextResponse } from 'next/server';
export const dynamic = 'force-dynamic';

import { isKnownChainId } from '@/lib/chains';
import { rpcCallForChain } from '@/lib/rpc';

/**
 * GET /api/v1/chain/tx?chainId=&hash=
 *
 * Returns the transaction and its receipt (fetched in parallel).
 * 400 on unknown chainId or missing hash.
 *
 * Issue #1217.
 */
export async function GET(request: NextRequest) {
  const params = new URL(request.url).searchParams;
  const chainIdStr = params.get('chainId');
  const hash = params.get('hash');

  if (!chainIdStr || !Number.isInteger(Number(chainIdStr)) || Number(chainIdStr) <= 0) {
    return NextResponse.json({ error: 'Missing or invalid chainId', code: 'BAD_PARAM' }, { status: 400 });
  }
  const chainId = Number(chainIdStr);

  if (!(await isKnownChainId(chainId))) {
    return NextResponse.json({ error: 'Unknown chainId', code: 'UNKNOWN_CHAIN_ID' }, { status: 400 });
  }

  if (!hash || !/^0x[0-9a-fA-F]{64}$/.test(hash)) {
    return NextResponse.json({ error: 'Missing or invalid tx hash', code: 'BAD_PARAM' }, { status: 400 });
  }

  try {
    const [tx, receipt] = await Promise.all([
      rpcCallForChain(chainId, 'eth_getTransactionByHash', [hash], { guarded: true }),
      rpcCallForChain(chainId, 'eth_getTransactionReceipt', [hash], { guarded: true }),
    ]) as [any, any];

    if (!tx) {
      return NextResponse.json({ error: 'Transaction not found', code: 'NOT_FOUND' }, { status: 404 });
    }

    return NextResponse.json({
      success: true,
      data: {
        tx: {
          hash: tx.hash,
          from: tx.from ?? null,
          to: tx.to ?? null,
          value: tx.value ?? null,
          nonce: tx.nonce != null ? Number(tx.nonce) : null,
          gas: tx.gas != null ? Number(tx.gas) : null,
          gasPrice: tx.gasPrice ?? null,
        },
        receipt: receipt
          ? {
              status: receipt.status === '0x1' || receipt.status === 1 ? 'ok' : 'failed',
              gasUsed: receipt.gasUsed != null ? Number(receipt.gasUsed) : null,
              blockNumber: receipt.blockNumber != null ? Number(receipt.blockNumber) : null,
              transactionIndex: receipt.transactionIndex != null ? Number(receipt.transactionIndex) : null,
            }
          : null,
      },
    });
  } catch (err: any) {
    return NextResponse.json({ error: err.message ?? 'RPC error', code: 'RPC_ERROR' }, { status: 502 });
  }
}
