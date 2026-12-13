import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import { normalizeAddress } from '@/lib/sealing-accountability';
import { fetchMasternodeData, type MasternodeInfo } from '@/lib/masternode';
import { EPOCHS_PER_DAY } from '@/lib/slo-budgets';
import {
  byScoreDescending,
  computeValidatorHealth,
  summarizeScorecard,
  type SealingWindow,
  type ValidatorChainStatus,
  type ValidatorHealthScore,
} from '@/lib/validator-health-scorecard';
import { computePercentiles, parseEpochsParam, type ValidatorPercentiles } from '@/lib/validator-percentiles';

export const dynamic = 'force-dynamic';

const MIN_WINDOW_DAYS = 1;
const MAX_WINDOW_DAYS = 90;
const DEFAULT_WINDOW_DAYS = 30;

interface PenaltyRow {
  address: string;
  penalized_count: string;
}

/**
 * GET /api/v1/validators/health-scorecard?days=30&address=0x...&network=mainnet
 *
 * Public validator health scorecard (Issue #430).
 *
 * Merges three public signals into a composite 0-100 score (graded A-F) per
 * validator — see lib/validator-health-scorecard for the scoring math:
 *
 *  - Sealing uptime over a rolling window (skynet.sealing_stats, migration
 *    106; 48 epochs/day at 900-block, ~2s epochs).
 *  - Penalty history within the window (skynet.penalty_events, migration
 *    105) plus the live penalized set.
 *  - Live status (active/standby/penalized) from the XDPoS masternode set.
 *
 * Every source degrades independently: a missing sealing table yields
 * storageReady=false with uptime omitted from the composite; a missing
 * penalty table yields penaltiesReady=false with zero penalty events; an
 * unreachable chain RPC yields chainAvailable=false with status 'unknown'
 * (scored neutral). The response is always 200 unless the parameters are
 * invalid.
 */
export async function GET(request: NextRequest) {
  try {
    // Public read — dashboard reads allowed, matching other v1 GETs.
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { searchParams } = new URL(request.url);
    const network = searchParams.get('network') ?? 'mainnet';

    const daysParam = searchParams.get('days');
    const days = daysParam === null ? DEFAULT_WINDOW_DAYS : Number(daysParam);
    if (!Number.isInteger(days) || days < MIN_WINDOW_DAYS || days > MAX_WINDOW_DAYS) {
      return NextResponse.json(
        { success: false, error: `Invalid days — must be an integer between ${MIN_WINDOW_DAYS} and ${MAX_WINDOW_DAYS}` },
        { status: 400 },
      );
    }

    // #1156: percentile window — last N epochs (default 10).
    const percentileEpochs = parseEpochsParam(searchParams.get('epochs'));
    if (percentileEpochs === null) {
      return NextResponse.json(
        { success: false, error: 'Invalid epochs — must be an integer between 1 and 2000' },
        { status: 400 },
      );
    }

    const addressParam = searchParams.get('address');
    let addressFilter: string | null = null;
    if (addressParam) {
      addressFilter = normalizeAddress(addressParam);
      if (!addressFilter) {
        return NextResponse.json(
          { success: false, error: 'Invalid address filter' },
          { status: 400 },
        );
      }
    }

    const windowEpochs = Math.ceil(days * EPOCHS_PER_DAY);

    // ── Sealing uptime (migration 106) ────────────────────────────────────
    let sealingByValidator = new Map<string, SealingWindow>();
    let storageReady = true;
    try {
      const rows = await queryAll(
        `SELECT masternode,
                SUM(assigned_slots)::int AS assigned_slots,
                SUM(sealed_slots)::int   AS sealed_slots,
                SUM(missed_slots)::int   AS missed_slots
         FROM skynet.sealing_stats
         WHERE epoch >= (SELECT COALESCE(MAX(epoch), 0) FROM skynet.sealing_stats) - $1
         GROUP BY masternode`,
        [windowEpochs],
      );
      sealingByValidator = new Map(
        rows.map((r: any) => [
          r.masternode,
          {
            assignedSlots: Number(r.assigned_slots) || 0,
            sealedSlots: Number(r.sealed_slots) || 0,
            missedSlots: Number(r.missed_slots) || 0,
          },
        ]),
      );
    } catch (error: any) {
      // sealing_stats may not be migrated yet — score without uptime evidence.
      if ((error as { code?: string })?.code !== '42P01') {
        console.warn('Health scorecard: sealing stats unavailable:', error?.message);
      }
      storageReady = false;
    }

    // ── Penalty history (migration 105) ───────────────────────────────────
    let penaltyCountByValidator = new Map<string, number>();
    let penaltiesReady = true;
    try {
      const rows = await queryAll<PenaltyRow>(
        `SELECT address,
                COUNT(*) FILTER (WHERE event_type = 'penalized')::int AS penalized_count
         FROM skynet.penalty_events
         WHERE detected_at >= NOW() - make_interval(days => $1)
         GROUP BY address`,
        [days],
      );
      penaltyCountByValidator = new Map(
        rows.map((r) => [r.address, Number(r.penalized_count) || 0]),
      );
    } catch (error: any) {
      if ((error as { code?: string })?.code !== '42P01') {
        console.warn('Health scorecard: penalty events unavailable:', error?.message);
      }
      penaltiesReady = false;
    }

    // ── Percentile window: last N epochs (#1156) ─────────────────────────
    let percentileSealing = new Map<string, SealingWindow>();
    try {
      const rows = await queryAll(
        `SELECT masternode,
                SUM(assigned_slots)::int AS assigned_slots,
                SUM(sealed_slots)::int   AS sealed_slots,
                SUM(missed_slots)::int   AS missed_slots
         FROM skynet.sealing_stats
         WHERE epoch > (SELECT COALESCE(MAX(epoch), 0) FROM skynet.sealing_stats) - $1
         GROUP BY masternode`,
        [percentileEpochs],
      );
      percentileSealing = new Map(
        rows.map((r: any) => [
          r.masternode,
          {
            assignedSlots: Number(r.assigned_slots) || 0,
            sealedSlots: Number(r.sealed_slots) || 0,
            missedSlots: Number(r.missed_slots) || 0,
          },
        ]),
      );
    } catch (error: any) {
      if ((error as { code?: string })?.code !== '42P01') {
        console.warn('Health scorecard: percentile window unavailable:', error?.message);
      }
    }

    // ── Live masternode set (best-effort chain read) ──────────────────────
    let chainAvailable = true;
    let epoch: number | null = null;
    let blockNumber: number | null = null;
    let liveByAddress = new Map<string, MasternodeInfo>();
    let livePenalized = new Set<string>();
    try {
      const data = await fetchMasternodeData(undefined, network);
      epoch = data.epoch;
      blockNumber = data.blockNumber;
      for (const list of [data.masternodes, data.standbynodes, data.penalized]) {
        for (const info of list) {
          liveByAddress.set(info.address.toLowerCase(), info);
        }
      }
      livePenalized = new Set(data.penalized.map((p) => p.address.toLowerCase()));
    } catch (error: any) {
      chainAvailable = false;
      console.warn('Health scorecard: live masternode set unavailable:', error?.message);
    }

    // ── Merge the three sources into scorecards ───────────────────────────
    const universe = new Set<string>([
      ...liveByAddress.keys(),
      ...sealingByValidator.keys(),
      ...penaltyCountByValidator.keys(),
    ]);
    // A filtered address with no data anywhere still gets a (neutral) row.
    if (addressFilter) universe.add(addressFilter);

    const validators: ValidatorHealthScore[] = [...universe].map((address) => {
      const live = liveByAddress.get(address);
      const status: ValidatorChainStatus = live ? live.status : 'unknown';
      return computeValidatorHealth({
        masternode: address,
        status,
        sealing: sealingByValidator.get(address) ?? null,
        penaltyEvents: penaltyCountByValidator.get(address) ?? 0,
        currentlyPenalized: livePenalized.has(address),
      });
    });
    validators.sort(byScoreDescending);

    // #1156: percentile vs the ACTIVE set (whole fleet when chain status is
    // unavailable), computed before any address filter so a filtered request
    // still ranks against everyone.
    const population = validators.filter((v) => (chainAvailable ? v.status === 'active' : true));
    const percentilesByAddress = computePercentiles(population, percentileSealing);
    const nullPercentiles: ValidatorPercentiles = { signingRate: null, sealShare: null, healthScore: null };
    const visible = addressFilter ? validators.filter((v) => v.masternode === addressFilter) : validators;

    return NextResponse.json(
      {
        success: true,
        data: {
          status: validators.length > 0 ? 'ok' : 'no_data',
          network,
          window: {
            days,
            epochs: windowEpochs,
          },
          storageReady,
          penaltiesReady,
          chainAvailable,
          epoch,
          blockNumber,
          percentileWindow: { epochs: percentileEpochs, populationSize: population.length },
          validators: visible.map((v) => ({
            rank: validators.indexOf(v) + 1,
            ...v,
            percentiles: percentilesByAddress.get(v.masternode) ?? nullPercentiles,
            stake: liveByAddress.get(v.masternode)?.stake ?? null,
            owner: liveByAddress.get(v.masternode)?.owner ?? null,
          })),
          summary: summarizeScorecard(visible),
        },
        timestamp: new Date().toISOString(),
      },
      { headers: { 'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=60' } },
    );
  } catch (error: any) {
    console.error('Validator health scorecard error:', error?.message);
    return NextResponse.json(
      { success: false, error: 'Failed to build validator health scorecard' },
      { status: 500 },
    );
  }
}
