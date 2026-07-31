import { NextRequest, NextResponse } from 'next/server';
import { queryOne } from '@/lib/db';
import { getCurrentEpoch } from '@/lib/consensus-epoch';
import {
  MASTERNODE_SNAPSHOT_CHAIN_ID,
  validatorSetForChain,
  type ValidatorSetCounts,
} from '@/lib/xdpos-panel';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/stats/xdpos-panel?chainId=
 *
 * Server-side half of the #913 phase 2 XDPoS consensus panel: the two
 * fields that need a DB round-trip (the real validator set, and the
 * measured-epoch reference for the cross-check) rather than being
 * derivable client-side from the WS `nodes`/`blocks` payloads already on
 * the page. Epoch-progress arithmetic itself (block height ÷ registry
 * epochLength) stays client-side, computed by the pure
 * `computeEpochProgress`/`crossCheckEpoch` in lib/xdpos-panel.ts against
 * the `measuredEpoch` this route returns.
 *
 * Both DB reads are skipped entirely for any chainId other than
 * MASTERNODE_SNAPSHOT_CHAIN_ID (50): skynet.masternode_snapshots has no
 * chain_id column and its single-chain collector only ever observes
 * mainnet, so querying it for another chain would silently return
 * mainnet's rows mislabeled as that chain's.
 *
 * Deliberately does NOT touch lib/stats-payload.ts (shared by SSR and
 * ws-server.ts) — this is a standalone client-side fetch from the new panel
 * component, not part of that contract.
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const chainIdRaw = searchParams.get('chainId');
    const chainId = chainIdRaw != null ? Number(chainIdRaw) : NaN;
    if (!Number.isInteger(chainId) || chainId <= 0) {
      return NextResponse.json(
        { success: false, error: 'chainId query parameter is required and must be a positive integer' },
        { status: 400 }
      );
    }

    let counts: ValidatorSetCounts | null = null;
    let measuredEpoch: number | null = null;

    if (chainId === MASTERNODE_SNAPSHOT_CHAIN_ID) {
      const row = await queryOne<{
        active: string | number;
        standby: string | number;
        penalized: string | number;
        epoch: number;
        as_of: string;
      }>(`
        WITH latest AS (
          SELECT MAX(epoch) AS epoch FROM skynet.masternode_snapshots
        )
        SELECT
          COUNT(*) FILTER (WHERE status = 'active') AS active,
          COUNT(*) FILTER (WHERE status = 'standby') AS standby,
          COUNT(*) FILTER (WHERE status = 'penalized') AS penalized,
          (SELECT epoch FROM latest) AS epoch,
          MAX(collected_at) AS as_of
        FROM skynet.masternode_snapshots
        WHERE epoch = (SELECT epoch FROM latest)
      `);
      if (row && row.epoch != null) {
        counts = {
          active: Number(row.active),
          standby: Number(row.standby),
          penalized: Number(row.penalized),
          epoch: Number(row.epoch),
          asOf: row.as_of,
        };
      }

      const current = await getCurrentEpoch();
      measuredEpoch = current?.epoch ?? null;
    }

    const validatorSet = validatorSetForChain(chainId, counts);

    return NextResponse.json(
      {
        success: true,
        data: { chainId, validatorSet, measuredEpoch },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' } }
    );
  } catch (error: any) {
    console.error('xdpos-panel error:', error?.message);
    return NextResponse.json({ success: false, error: 'Failed to load XDPoS panel data' }, { status: 500 });
  }
}
