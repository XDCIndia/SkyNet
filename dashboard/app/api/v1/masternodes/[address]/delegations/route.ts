import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { fetchCandidateDetail, fetchMasternodeData } from '@/lib/masternode';
import {
  computeStakeBreakdown,
  listStakeHistory,
  normalizeAddress,
  recordStakeSnapshot,
  stakeHistoryAvailable,
  withStakeDeltas,
} from '@/lib/masternode-identity';
import { toXdcAddress } from '@/lib/ui-utils';

export const dynamic = 'force-dynamic';

const ADDRESS_RE = /^(0x|xdc)[0-9a-fA-F]{40}$/;

/**
 * GET /api/v1/masternodes/[address]/delegations
 *
 * Voter/delegation breakdown (Issue #698): splits the masternode's total
 * stake into self stake (the owner address's own vote, or the residual when
 * the owner is not in the voter set) vs delegated stake, returns the full
 * voter list, and serves per-epoch stake-change history from
 * skynet.masternode_stake_history (migration 150). Each request records a
 * best-effort snapshot for the current epoch so history accrues as the
 * detail page is viewed.
 *
 * Query params:
 *   historyLimit — number of stake-history epochs to return (default 30, max 200)
 *
 * Degrades gracefully: 404 when the address is not a current candidate,
 * `persisted: false` when migration 150 is not applied (history is then
 * empty).
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> },
) {
  try {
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
    const rawHistoryLimit = parseInt(searchParams.get('historyLimit') || '30', 10) || 30;
    const historyLimit = Math.min(Math.max(rawHistoryLimit, 1), 200);

    const detail = await fetchCandidateDetail(undefined, address);
    if (!detail) {
      return NextResponse.json(
        { success: false, error: 'Masternode not found' },
        { status: 404 },
      );
    }

    const breakdown = computeStakeBreakdown(detail.stake, detail.owner, detail.voters);

    // Best-effort snapshot of the current epoch — never fails the request.
    // fetchMasternodeData is cached (5 min TTL) so this rarely re-hits the RPC.
    let persisted = await stakeHistoryAvailable();
    if (persisted) {
      try {
        const masternodeData = await fetchMasternodeData();
        persisted = await recordStakeSnapshot(address, masternodeData.epoch, breakdown);
      } catch (error) {
        console.warn('Delegations: stake snapshot unavailable:', (error as Error).message);
      }
    }

    const historyRows = persisted ? await listStakeHistory(address, historyLimit) : null;
    const history = historyRows ? withStakeDeltas(historyRows) : [];

    return NextResponse.json(
      {
        success: true,
        data: {
          address,
          xdcAddress: toXdcAddress(address),
          breakdown: {
            totalStake: breakdown.totalStake,
            selfStake: breakdown.selfStake,
            delegatedStake: breakdown.delegatedStake,
            selfStakePercent: Number(breakdown.selfStakePercent.toFixed(2)),
            delegatedStakePercent: Number(breakdown.delegatedStakePercent.toFixed(2)),
            voterCount: breakdown.voterCount,
            delegatedVoterCount: breakdown.delegatedVoterCount,
            selfIsVoter: breakdown.selfIsVoter,
          },
          voters: detail.voters.map((v) => ({
            address: v.address,
            xdcAddress: v.xdcAddress,
            stake: v.stake,
            isSelf:
              detail.owner != null &&
              normalizeAddress(v.address) === normalizeAddress(detail.owner),
          })),
          history,
          persisted: persisted && historyRows != null,
        },
        timestamp: new Date().toISOString(),
      },
      {
        headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' },
      },
    );
  } catch (error: any) {
    console.error('Error fetching masternode delegations:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch masternode delegations' },
      { status: 500 },
    );
  }
}
