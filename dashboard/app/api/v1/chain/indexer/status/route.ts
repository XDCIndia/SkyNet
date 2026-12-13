/**
 * Chain-Data Indexer Status — Issue #679
 *
 * GET /api/v1/chain/indexer/status → per-chain indexer cursor, chain tip,
 * lag and health as recorded by the ChainIndexer background job in
 * skynet.chain_indexer_state (migration 199), plus the registered decode
 * contracts from skynet.chain_indexer_contracts. Dashboard read requests
 * are served without an API key, like /api/v1/explorers/integrity.
 */

import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { getIndexerStatus, getIndexedContracts } from '@/lib/chain-indexer';

export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const [status, contracts] = await Promise.all([
      getIndexerStatus(),
      getIndexedContracts(),
    ]);

    const chains = status.rows.map((row) => {
      const lastIndexedBlock = Number(row.last_indexed_block);
      const chainTip = row.chain_tip != null ? Number(row.chain_tip) : null;
      return {
        chainId: Number(row.chain_id),
        status: row.status,
        lastIndexedBlock,
        lastIndexedHash: row.last_indexed_hash ?? null,
        chainTip,
        lag: chainTip != null && lastIndexedBlock >= 0 ? chainTip - lastIndexedBlock : null,
        lastError: row.last_error ?? null,
        consecutiveFailures: Number(row.consecutive_failures ?? 0),
        lastRunAt: row.last_run_at ?? null,
        updatedAt: row.updated_at,
      };
    });

    return NextResponse.json({
      success: true,
      data: {
        storageReady: status.storageReady && contracts.storageReady,
        chains,
        contracts: contracts.rows.map((c) => ({
          id: c.id,
          chainId: c.chainId,
          address: c.address,
          name: c.name,
          isActive: c.isActive,
          events: c.events.map((e) => ({ name: e.name, signature: e.signature })),
        })),
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error fetching chain indexer status:', error);
    return NextResponse.json(
      { error: 'Failed to fetch chain indexer status', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
