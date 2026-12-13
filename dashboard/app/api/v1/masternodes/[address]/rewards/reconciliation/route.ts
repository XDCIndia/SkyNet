/**
 * GET/POST /api/v1/masternodes/[address]/rewards/reconciliation
 *
 * Reward payout reconciliation + voter reward distribution audit (#741).
 *
 * GET — reconcile the ledger's actual per-epoch payouts against the
 * persisted uniform-share expectations (migration 151): every epoch
 * classifies as matched (within toleranceWei), shortfall, surplus, or
 * unreconciled (no expectation persisted). Also returns the recorded
 * voter-distribution audit history (migration 175).
 *
 *   Query params: sinceEpoch, untilEpoch, limit (<=500), toleranceWei,
 *                 auditLimit (<=500)
 *
 * POST — run a voter reward distribution audit for one epoch: compute the
 * exact expected per-voter split of the epoch reward (voter share from
 * REWARD_VOTER_SHARE_PCT, default 90%, proportional to stake), audit the
 * actually-delivered payouts against it, and persist the run to
 * skynet.reward_payout_audits (idempotent per (address, epoch)).
 *
 *   Body: { epoch, epochRewardWei?, voterStakes: [{address, stakeWei}],
 *           voterPayouts?: [{address, amountWei}], voterSharePct?,
 *           toleranceWei? }
 *   epochRewardWei defaults to the ledger row for (address, epoch) when
 *   omitted. Degrades with persisted: false when migration 175 is absent.
 */

import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { withErrorHandling, validateBody } from '@/lib/errors';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest, requirePermission } from '@/lib/auth';
import {
  checkpointBlockForEpoch,
  listEpochRewards,
  normalizeAddress,
} from '@/lib/reward-ledger';
import {
  auditVoterDistribution,
  computeVoterDistribution,
  getVoterSharePct,
  listPayoutAudits,
  recordPayoutAudit,
  reconcilePayouts,
} from '@/lib/reward-reconciliation';
import { toXdcAddress } from '@/lib/ui-utils';

export const dynamic = 'force-dynamic';

const ADDRESS_RE = /^(0x|xdc)[0-9a-fA-F]{40}$/;
const WEI_RE = /^\d+$/;

const WeiString = z.string().regex(WEI_RE, 'expected a decimal wei string');

const AuditSchema = z.object({
  epoch: z.number().int().min(0),
  epochRewardWei: WeiString.optional(),
  voterStakes: z
    .array(z.object({ address: z.string().min(1).max(100), stakeWei: WeiString }))
    .min(1)
    .max(500),
  voterPayouts: z
    .array(z.object({ address: z.string().min(1).max(100), amountWei: WeiString }))
    .max(2000)
    .optional(),
  voterSharePct: z.number().min(0.01).max(100).optional(),
  toleranceWei: WeiString.optional(),
});

function parseEpochParam(searchParams: URLSearchParams, name: string): number | null {
  const value = searchParams.get(name);
  if (value == null) return null;
  const parsed = parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return NaN;
  return parsed;
}

async function getHandler(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> },
) {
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
  const sinceEpoch = parseEpochParam(searchParams, 'sinceEpoch');
  const untilEpoch = parseEpochParam(searchParams, 'untilEpoch');
  if (Number.isNaN(sinceEpoch) || Number.isNaN(untilEpoch)) {
    return NextResponse.json(
      { success: false, error: 'Invalid sinceEpoch/untilEpoch filter' },
      { status: 400 },
    );
  }
  const limit = Math.min(Math.max(parseInt(searchParams.get('limit') || '100', 10) || 100, 1), 500);
  const auditLimit = Math.min(
    Math.max(parseInt(searchParams.get('auditLimit') || '50', 10) || 50, 1),
    500,
  );
  const toleranceWei = searchParams.get('toleranceWei') ?? '0';
  if (!WEI_RE.test(toleranceWei)) {
    return NextResponse.json(
      { success: false, error: 'Invalid toleranceWei (expected a decimal wei string)' },
      { status: 400 },
    );
  }

  const result = await listEpochRewards(address, {
    limit,
    sinceEpoch: sinceEpoch ?? undefined,
    untilEpoch: untilEpoch ?? undefined,
  });

  // null => migration 117/151 not applied yet: nothing to reconcile.
  const persisted = result !== null;
  const report = reconcilePayouts(result?.rewards ?? [], toleranceWei);
  const audits = persisted ? await listPayoutAudits(address, auditLimit).catch(() => null) : null;

  return NextResponse.json(
    {
      success: true,
      data: {
        address,
        xdcAddress: toXdcAddress(address),
        reconciliation: report,
        voterAudits: audits ?? [],
        voterAuditCount: audits?.length ?? 0,
        voterSharePct: getVoterSharePct(),
        persisted: persisted && audits !== null,
        runAudit: `/api/v1/masternodes/${address}/rewards/reconciliation (POST)`,
      },
      timestamp: new Date().toISOString(),
    },
    {
      headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' },
    },
  );
}

async function postHandler(
  request: NextRequest,
  { params }: { params: Promise<{ address: string }> },
) {
  const auth = await authenticateRequest(request);
  if (!auth.valid) {
    return authFailureResponse(auth);
  }
  const denied = requirePermission(auth, 'admin');
  if (denied) return denied;

  const { address: rawAddress } = await params;
  if (!rawAddress || !ADDRESS_RE.test(rawAddress)) {
    return NextResponse.json(
      { success: false, error: 'Invalid masternode address (expected 0x/xdc + 40 hex chars)' },
      { status: 400 },
    );
  }
  const address = normalizeAddress(rawAddress);

  const body = await validateBody(request, AuditSchema);

  // Default the epoch reward from the persisted ledger row when not given.
  let epochRewardWei = body.epochRewardWei ?? null;
  if (epochRewardWei == null) {
    const result = await listEpochRewards(address, {
      limit: 1,
      sinceEpoch: body.epoch,
      untilEpoch: body.epoch,
    });
    epochRewardWei = result?.rewards.find((r) => r.epoch === body.epoch)?.rewardWei ?? null;
    if (epochRewardWei == null) {
      return NextResponse.json(
        {
          success: false,
          error: `No ledger row for epoch ${body.epoch} — pass epochRewardWei explicitly`,
        },
        { status: 400 },
      );
    }
  }

  const distribution = computeVoterDistribution(
    epochRewardWei,
    body.voterStakes,
    body.voterSharePct,
  );
  if (distribution == null) {
    return NextResponse.json(
      { success: false, error: 'No usable voter stakes (all zero or malformed)' },
      { status: 400 },
    );
  }

  const actuals = new Map<string, string>(
    (body.voterPayouts ?? []).map((p) => [p.address, p.amountWei]),
  );
  const audit = auditVoterDistribution(distribution, actuals, body.toleranceWei ?? '0');

  const persisted = await recordPayoutAudit({
    address,
    epoch: body.epoch,
    checkpointBlock: checkpointBlockForEpoch(body.epoch),
    epochRewardWei: distribution.epochRewardWei,
    audit,
  });

  return NextResponse.json(
    {
      success: true,
      data: {
        address,
        xdcAddress: toXdcAddress(address),
        epoch: body.epoch,
        checkpointBlock: checkpointBlockForEpoch(body.epoch),
        distribution,
        audit,
        persisted,
      },
      timestamp: new Date().toISOString(),
    },
    { status: persisted ? 201 : 200 },
  );
}

const wrappedGet = withErrorHandling(getHandler);
export const GET = (
  request: NextRequest,
  context: { params: Promise<{ address: string }> }
) => wrappedGet(request, context);

const wrappedPost = withErrorHandling(postHandler);
export const POST = (
  request: NextRequest,
  context: { params: Promise<{ address: string }> }
) => wrappedPost(request, context);
