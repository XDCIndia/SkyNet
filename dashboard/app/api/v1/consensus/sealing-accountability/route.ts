import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  EPOCH_LENGTH,
  getEpochSealing,
  normalizeAddress,
} from '@/lib/sealing-accountability';
import { getJobState } from '@/lib/job-monitor';

export const dynamic = 'force-dynamic';

const MAX_EPOCHS_BACK = 100;

/** Name registered with the job monitor in services/background-jobs.ts. */
const SEALING_BACKFILL_JOB_NAME = 'SealingAccountability';

/**
 * GET /api/v1/consensus/sealing-accountability?epoch=N&masternode=0x...
 *
 * Per-epoch sealing-slot accountability (Issue #473): which masternodes
 * sealed their assigned slots in epoch N (XDPoS 2.0, epoch = 900 blocks).
 *
 * - `epoch` omitted: returns the most recent epochs with cached stats
 *   (summary list) plus the latest epoch's full per-masternode breakdown.
 * - Results are cached in skynet.sealing_stats; fresh computation falls back
 *   to observed blocks (skynet.stats_blocks) + RPC masternode set.
 * - Degrades gracefully: RPC failure -> data.status = 'unavailable';
 *   no observed blocks -> data.status = 'no_data'.
 */
export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { searchParams } = new URL(request.url);
    const epochParam = searchParams.get('epoch');
    const masternodeParam = searchParams.get('masternode');
    const network = searchParams.get('network') || undefined;

    // Optional per-masternode filter (validated; node/RPC strings are hostile)
    let masternodeFilter: string | null = null;
    if (masternodeParam) {
      masternodeFilter = normalizeAddress(masternodeParam);
      if (!masternodeFilter) {
        return NextResponse.json(
          { success: false, error: 'Invalid masternode address' },
          { status: 400 },
        );
      }
    }

    if (epochParam === null || epochParam === '') {
      return handleLatest(masternodeFilter);
    }

    const epoch = Number(epochParam);
    if (!Number.isInteger(epoch) || epoch < 0 || epoch > 10_000_000) {
      return NextResponse.json(
        { success: false, error: 'Invalid epoch' },
        { status: 400 },
      );
    }

    // Guard against computing arbitrarily future epochs (RPC/DB abuse)
    const currentEpoch = await getCurrentEpochEstimate();
    if (currentEpoch !== null && epoch > currentEpoch) {
      return NextResponse.json(
        { success: false, error: `Epoch ${epoch} is in the future (current: ${currentEpoch})` },
        { status: 400 },
      );
    }

    const result = await getEpochSealing(epoch, network);
    if (masternodeFilter) {
      result.masternodes = result.masternodes.filter((m) => m.address === masternodeFilter);
    }

    return NextResponse.json(
      { success: true, data: result, timestamp: new Date().toISOString() },
      { headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=60' } },
    );
  } catch (error: any) {
    console.error('Sealing accountability error:', error.message);
    return NextResponse.json(
      { success: false, error: error.message },
      { status: 500 },
    );
  }
}

/** Latest cached epoch + summary of recent epochs (default view). */
async function handleLatest(masternodeFilter: string | null) {
  let recent: any[];
  try {
    recent = await queryAll(
    `SELECT epoch,
            COUNT(*)::int                                  AS masternode_count,
            SUM(assigned_slots)::int                       AS assigned_slots,
            SUM(sealed_slots)::int                         AS sealed_slots,
            SUM(missed_slots)::int                         AS missed_slots,
            MAX(computed_at)                               AS computed_at
     FROM skynet.sealing_stats
     GROUP BY epoch
     ORDER BY epoch DESC
     LIMIT $1`,
    [MAX_EPOCHS_BACK + 1],
    );
  } catch {
    // sealing_stats table may not exist yet (migration 106 not applied)
    recent = [];
  }

  if (recent.length === 0) {
    // #813: this used to hardcode "backfill job has not run" whenever the
    // cache was empty — true on a fresh deploy, but false (and misleading to
    // an operator) once the backfill job has actually been running every 5
    // minutes and failing every time (RPC unavailable). Report what the job
    // monitor actually observed instead of assuming "never started".
    const jobState = getJobState(SEALING_BACKFILL_JOB_NAME);
    const status: 'no_data' | 'unavailable' =
      jobState && jobState.consecutiveFailures > 0 ? 'unavailable' : 'no_data';
    const error =
      !jobState || !jobState.lastRunAt
        ? 'No sealing stats computed yet — backfill job has not run'
        : jobState.consecutiveFailures > 0
          ? `Backfill job has run but is failing (${jobState.consecutiveFailures} consecutive ` +
            `failures, last at ${jobState.lastFailureAt}). Last error: ${jobState.lastError ?? 'unknown'}`
          : 'Backfill job has run but found no eligible epochs yet (no observed blocks)';

    return NextResponse.json(
      {
        success: true,
        data: {
          status,
          error,
          recentEpochs: [],
          latest: null,
        },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'public, s-maxage=30, stale-while-revalidate=30' } },
    );
  }

  const latestEpoch = recent[0].epoch as number;
  const latest = await getEpochSealing(latestEpoch);
  if (masternodeFilter) {
    latest.masternodes = latest.masternodes.filter((m) => m.address === masternodeFilter);
  }

  return NextResponse.json(
    {
      success: true,
      data: {
        status: 'ok',
        recentEpochs: recent.map((r: any) => ({
          epoch: r.epoch,
          masternodeCount: r.masternode_count,
          assignedSlots: r.assigned_slots,
          sealedSlots: r.sealed_slots,
          missedSlots: r.missed_slots,
          sealRate:
            r.assigned_slots > 0
              ? Math.round((r.sealed_slots / r.assigned_slots) * 10000) / 100
              : null,
          computedAt: r.computed_at ? new Date(r.computed_at).toISOString() : null,
        })),
        latest,
      },
      timestamp: new Date().toISOString(),
    },
    { headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=60' } },
  );
}

/** Best-effort current epoch from observed blocks; null when unknown. */
async function getCurrentEpochEstimate(): Promise<number | null> {
  try {
    const rows = await queryAll(`SELECT MAX(number) AS max_number FROM skynet.stats_blocks`);
    const maxBlock = parseInt(rows[0]?.max_number ?? '0', 10);
    return maxBlock ? Math.floor(maxBlock / EPOCH_LENGTH) : null;
  } catch {
    return null;
  }
}
