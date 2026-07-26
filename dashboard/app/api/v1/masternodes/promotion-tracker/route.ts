import { NextRequest, NextResponse } from 'next/server';
import { fetchMasternodeData } from '@/lib/masternode';
import { getRpcUrl, resolveNetwork } from '@/lib/rpc';
import {
  buildPromotionTracker,
  fetchLastSealingActivity,
  parseStakeXdc,
  MASTERNODE_SET_SIZE,
  SEALING_SCAN_DEPTH,
  CandidateInput,
} from '@/lib/promotion-tracker';

export const dynamic = 'force-dynamic';

// Last-good payload, served with status 'stale' when the RPC goes down.
// Module scope = best-effort per serverless instance.
let lastGood: { payload: unknown; cachedAt: string } | null = null;

function clampInt(raw: string | null, fallback: number, max: number): number {
  const n = parseInt(raw ?? '', 10);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, max);
}

/**
 * GET /api/v1/masternodes/promotion-tracker
 *
 * Standby → masternode promotion tracker (Issue #472): candidates ranked by
 * staked votes around the top-108 cutoff, gap-to-promotion / buffer metrics,
 * estimated blocks-to-promotion, and last-sealing activity.
 *
 * Query params:
 *   above   ranks above the cutoff to include (default 10, max 100)
 *   below   ranks below the cutoff to include (default 15, max 100)
 *   address include this candidate plus ±10 rank context (xdc.../0x...)
 *   network mainnet | apothem
 *
 * Degrades gracefully: on RPC failure serves the last-good payload with
 * status 'stale', or status 'unavailable' when nothing is cached. Never 500s.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const network = resolveNetwork(searchParams.get('network'));
  const above = clampInt(searchParams.get('above'), 10, 100);
  const below = clampInt(searchParams.get('below'), 15, 100);
  const focusRaw = searchParams.get('address');

  try {
    const data = await fetchMasternodeData(undefined, network);

    const candidates: CandidateInput[] = [
      ...data.masternodes.map((m) => ({
        address: m.address,
        xdcAddress: m.xdcAddress,
        stakeXdc: parseStakeXdc(m.stake),
        tier: 'active' as const,
      })),
      ...data.standbynodes.map((m) => ({
        address: m.address,
        xdcAddress: m.xdcAddress,
        stakeXdc: parseStakeXdc(m.stake),
        tier: 'standby' as const,
      })),
      ...data.penalized.map((m) => ({
        address: m.address,
        xdcAddress: m.xdcAddress,
        stakeXdc: parseStakeXdc(m.stake),
        tier: 'penalized' as const,
      })),
    ];

    // Last-sealing scan — independent failure domain, never fatal.
    const sealing = await fetchLastSealingActivity(
      getRpcUrl(network),
      data.blockNumber
    );

    const tracker = buildPromotionTracker({
      epoch: data.epoch,
      blockNumber: data.blockNumber,
      candidates,
      sealing,
    });

    // Select the rank window around the cutoff, plus focus-address context.
    // When fewer candidates than the set size exist, the effective cutoff is
    // the tail of the ranking (bottom ranks are first to be displaced).
    const ranks = new Set<number>();
    const cutoffRank = Math.min(MASTERNODE_SET_SIZE, tracker.candidateCount);
    const lo = Math.max(1, cutoffRank - above + 1);
    const hi = Math.min(tracker.candidateCount, cutoffRank + below);
    for (let r = lo; r <= hi; r++) ranks.add(r);

    let focusAddress: string | null = null;
    if (focusRaw) {
      const clean = focusRaw.toLowerCase().replace(/^xdc/, '0x');
      const focus = tracker.candidates.find((c) => c.address === clean);
      if (focus) {
        focusAddress = focus.address;
        for (let r = Math.max(1, focus.rank - 10); r <= focus.rank + 10; r++) {
          ranks.add(r);
        }
      }
    }

    const windowed = tracker.candidates.filter((c) => ranks.has(c.rank));

    const payload = {
      status: 'ok' as const,
      epoch: tracker.epoch,
      blockNumber: tracker.blockNumber,
      setSize: tracker.setSize,
      candidateCount: tracker.candidateCount,
      cutoff: {
        rank: tracker.setSize,
        stakeXdc: tracker.cutoffStakeXdc,
        address: tracker.cutoffAddress,
      },
      nextEpoch: {
        blocksRemaining: tracker.blocksToNextEpoch,
        estimatedAt: tracker.estNextEpochAt,
      },
      sealingScan: {
        depth: SEALING_SCAN_DEPTH,
        available: sealing !== null,
      },
      focusAddress,
      candidates: windowed,
    };

    lastGood = { payload, cachedAt: new Date().toISOString() };

    return NextResponse.json(
      { success: true, data: payload, timestamp: new Date().toISOString() },
      {
        headers: {
          'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=30',
        },
      }
    );
  } catch (error: any) {
    console.error('Error building promotion tracker:', error?.message ?? error);

    if (lastGood) {
      return NextResponse.json(
        {
          success: true,
          data: { ...(lastGood.payload as object), status: 'stale', cachedAt: lastGood.cachedAt },
          timestamp: new Date().toISOString(),
        },
        { headers: { 'Cache-Control': 'no-store' } }
      );
    }

    return NextResponse.json(
      {
        success: true,
        data: {
          status: 'unavailable',
          reason: 'Masternode RPC is currently unreachable; promotion data will return when the RPC recovers.',
        },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }
}
