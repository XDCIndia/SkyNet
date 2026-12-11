import { NextRequest, NextResponse } from 'next/server';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest } from '@/lib/auth';
import {
  buildEconomicHealthReport,
  DEFAULT_FORECAST_WINDOW_EPOCHS,
} from '@/lib/economic-health';
import { fetchMasternodeData, findValidatorInfo, parseStakeXdc } from '@/lib/masternode';
import { listPenaltyEvents } from '@/lib/penalty-tracker';
import {
  getXdcPriceQuote,
  iterateEpochRewards,
  listEpochRewards,
  listRewardShortfalls,
  normalizeAddress,
  syncRewardsFromChain,
  EpochReward,
} from '@/lib/reward-ledger';
import { toXdcAddress } from '@/lib/ui-utils';

export const dynamic = 'force-dynamic';

const ADDRESS_RE = /^(0x|xdc)[0-9a-fA-F]{40}$/;

/**
 * Fire a slashing-risk alert when the computed level is high/critical —
 * best-effort, lazily imported so a broken alert pipeline never fails the
 * report. Dedup + 24h cooldown live in the alert engine.
 */
async function maybeAlertSlashingRisk(report: {
  slashingRisk: { score: number; level: string; reasons: string[] };
}, address: string): Promise<void> {
  const level = report.slashingRisk.level;
  if (level !== 'high' && level !== 'critical') return;
  try {
    const { fireSlashingRiskAlert } = await import('@/lib/alert-engine');
    await fireSlashingRiskAlert({
      address,
      score: report.slashingRisk.score,
      level,
      reasons: report.slashingRisk.reasons,
    });
  } catch (error) {
    console.warn('Economic health: slashing-risk alert unavailable:', (error as Error).message);
  }
}

/**
 * GET /api/v1/masternodes/[address]/economic-health
 * Economic health layer per validator (Issue #433).
 *
 * Combines reward forecasting (trailing-mean projection + annualized yield
 * vs the on-chain stake), a slashing risk calculator (penalized status,
 * penalty transitions, reward shortfalls, downtime), a stake-efficiency
 * score and a missed-block cost estimate into one report. High/critical
 * slashing risk is paged through the alert engine. CSV/PDF tax exports are
 * linked from the reward ledger endpoints (Epic #477).
 *
 * Query params:
 *   sinceEpoch, untilEpoch — restrict the evaluation range
 *   window=N  — forecast window in epochs (default 30, max 90)
 *   live=0    — skip the chain sync (score the recorded ledger only)
 *   epochs=N  — how many recent epochs to sync (default 10, max 30)
 *
 * Privacy: per-validator economics are served under the same auth contract
 * as the reward ledger (dashboard reads or authenticated API requests).
 *
 * Degrades gracefully: RPC outage → recorded ledger with
 * `chainAvailable: false`; missing migrations → chain-only rows with
 * `persisted: false`; missing price feed → USD fields null with
 * `usdAvailable: false`; missing masternode contract data → stake/yield
 * null with `validatorFound: false`.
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
    const windowParam =
      parseInt(searchParams.get('window') || String(DEFAULT_FORECAST_WINDOW_EPOCHS), 10) ||
      DEFAULT_FORECAST_WINDOW_EPOCHS;
    const forecastWindow = Math.min(Math.max(windowParam, 1), 90);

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
        console.warn('Economic health: chain sync unavailable:', (error as Error).message);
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

    // Evaluation window for penalty/shortfall counts: the forecast window
    // ending at the latest known epoch.
    const lastKnownEpoch = rows.reduce<number | null>(
      (acc, r) => (acc == null ? r.epoch : Math.max(acc, r.epoch)),
      currentEpoch,
    );
    const windowStart = lastKnownEpoch != null ? lastKnownEpoch - forecastWindow + 1 : null;

    // Best-effort validator context from the masternode contract (stake +
    // live status for yield and slashing risk). Never fails the request.
    let status: 'active' | 'standby' | 'penalized' | null = null;
    let stakeXdc: number | null = null;
    let validatorFound = false;
    try {
      const mnData = await fetchMasternodeData();
      const info = findValidatorInfo(mnData, address);
      if (info) {
        validatorFound = true;
        status = info.status;
        stakeXdc = parseStakeXdc(info.stake);
      }
    } catch (error) {
      console.warn('Economic health: masternode data unavailable:', (error as Error).message);
    }

    // Best-effort penalty + shortfall counts within the window (null when
    // the migrations are not applied — treated as 0).
    let penaltyEvents = 0;
    try {
      const penalties = await listPenaltyEvents({
        address,
        eventType: 'penalized',
        limit: 100,
        sinceEpoch: windowStart ?? undefined,
      });
      penaltyEvents = penalties?.events.length ?? 0;
    } catch {
      penaltyEvents = 0;
    }

    let rewardShortfalls = 0;
    try {
      const shortfalls = await listRewardShortfalls(address, 100);
      rewardShortfalls = (shortfalls ?? []).filter(
        (s) => inRange(s.epoch) && (windowStart == null || s.epoch >= windowStart),
      ).length;
    } catch {
      rewardShortfalls = 0;
    }

    // Optional USD price feed — never fails the request.
    const quote = await getXdcPriceQuote();

    const report = buildEconomicHealthReport({
      rows,
      status,
      stakeXdc,
      penaltyEvents,
      rewardShortfalls,
      priceUsd: quote.priceUsd,
      forecastWindowEpochs: forecastWindow,
    });

    // Slashing risk alerts — best-effort, deduped by the alert engine.
    await maybeAlertSlashingRisk(report, address);

    const rangeQuery =
      (sinceEpoch != null ? `&sinceEpoch=${sinceEpoch}` : '') +
      (untilEpoch != null ? `&untilEpoch=${untilEpoch}` : '');

    return NextResponse.json(
      {
        success: true,
        data: {
          address,
          xdcAddress: toXdcAddress(address),
          ...report,
          evaluatedRows: rows.length,
          chainAvailable,
          currentEpoch,
          persisted: persisted && chainPersisted,
          validatorFound,
          usdAvailable: quote.priceUsd != null,
          priceUsd: quote.priceUsd,
          priceSource: quote.source,
          exportCsv: `/api/v1/masternodes/${address}/rewards?format=csv&live=0${rangeQuery}`,
          exportPdf: `/api/v1/masternodes/${address}/rewards?format=pdf&live=0${rangeQuery}`,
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
    console.error('Error computing economic health:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to compute economic health' },
      { status: 500 },
    );
  }
}
