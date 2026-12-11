import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { computeRewardEfficiency } from '@/lib/reward-efficiency';
import {
  iterateEpochRewards,
  listEpochRewards,
  normalizeAddress,
  syncRewardsFromChain,
  EpochReward,
} from '@/lib/reward-ledger';
import { toXdcAddress } from '@/lib/ui-utils';

export const dynamic = 'force-dynamic';

const ADDRESS_RE = /^(0x|xdc)[0-9a-fA-F]{40}$/;

/**
 * GET /api/v1/masternodes/[address]/rewards/efficiency
 * Reward efficiency score per masternode (Issue #738).
 *
 * Returns realized rewards vs the theoretical maximum (the ledger's
 * uniform-share expectation, migration 151) over an epoch range, the
 * efficiency percentage, and miss-cost attribution splitting the gap into
 * missed-signature losses (partial epochs) and downtime losses
 * (zero-reward epochs).
 *
 * Query params:
 *   sinceEpoch, untilEpoch — restrict the score to an epoch range
 *   live=0   — skip the chain sync (score the recorded ledger only)
 *   epochs=N — how many recent epochs to sync (default 10, max 30)
 *
 * Degrades gracefully: a best-effort chain sync refreshes the ledger first;
 * when the RPC is unreachable the score is computed from the recorded
 * ledger with `chainAvailable: false`, and when migration 117/151 is not
 * applied it falls back to this sync's chain rows with `persisted: false`.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> },
) {
  try {
    // Authenticate request (dashboard reads allowed, matching other v1 GETs)
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { address: rawAddress } = await params;
    if (!rawAddress || !ADDRESS_RE.test(rawAddress)) {
      return NextResponse.json(
        { success: false, error: 'Invalid masternode address (expected 0x/xdc + 40 hex chars)' },
        { status: 400 },
      );
    }
    const address = normalizeAddress(rawAddress);

    const { searchParams } = new URL(request.url);
    const skipLive = searchParams.get('live') === '0';
    const epochsParam = parseInt(searchParams.get('epochs') || '10', 10) || 10;
    const epochsBack = Math.min(Math.max(epochsParam, 1), 30);

    const parseEpochParam = (name: string): number | null => {
      const value = searchParams.get(name);
      if (value == null) return null;
      const parsed = parseInt(value, 10);
      if (!Number.isFinite(parsed) || parsed < 0) return NaN;
      return parsed;
    };
    const sinceEpoch = parseEpochParam('sinceEpoch');
    const untilEpoch = parseEpochParam('untilEpoch');
    if (Number.isNaN(sinceEpoch) || Number.isNaN(untilEpoch)) {
      return NextResponse.json(
        { success: false, error: 'Invalid sinceEpoch/untilEpoch filter' },
        { status: 400 },
      );
    }
    const inRange = (epoch: number) =>
      (sinceEpoch == null || epoch >= sinceEpoch) && (untilEpoch == null || epoch <= untilEpoch);

    // Best-effort chain sync — RPC failures must not fail the request.
    let chainAvailable = false;
    let chainPersisted = true;
    let currentEpoch: number | null = null;
    let chainRewards: EpochReward[] = [];
    if (!skipLive) {
      try {
        const sync = await syncRewardsFromChain(address, epochsBack);
        chainAvailable = true;
        chainPersisted = sync.persisted;
        currentEpoch = sync.currentEpoch;
        chainRewards = sync.rewards;
      } catch (error) {
        console.warn('Reward efficiency: chain sync unavailable:', (error as Error).message);
      }
    }

    // Score the persisted ledger when migrated; otherwise fall back to the
    // rows from this request's chain sync (persisted: false).
    const probe = await listEpochRewards(address, { limit: 1 });
    const persisted = probe !== null;
    let rows: EpochReward[];
    if (persisted) {
      rows = [];
      for await (const row of iterateEpochRewards(address, 500, {
        sinceEpoch: sinceEpoch ?? undefined,
        untilEpoch: untilEpoch ?? undefined,
      })) {
        rows.push(row);
      }
    } else {
      rows = chainRewards.filter((r) => inRange(r.epoch));
    }

    const efficiency = computeRewardEfficiency(rows);

    return NextResponse.json(
      {
        success: true,
        data: {
          address,
          xdcAddress: toXdcAddress(address),
          ...efficiency,
          chainAvailable,
          currentEpoch,
          persisted: persisted && chainPersisted,
        },
        timestamp: new Date().toISOString(),
      },
      {
        headers: {
          'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30',
        },
      },
    );
  } catch (error: any) {
    console.error('Error computing reward efficiency:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to compute reward efficiency' },
      { status: 500 },
    );
  }
}
