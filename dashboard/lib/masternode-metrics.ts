/**
 * Producer for the xdc_masternode_* Prometheus series (#1164).
 *
 * Called by GET /api/v1/metrics before the registry is rendered. Off unless
 * METRICS_MASTERNODE_ENABLED=true. Reads the latest-epoch masternode set, the
 * reward ledger, penalty events and sealing stats (all existing tables, SQL in
 * lib/db/queries/), caches the result for 15 s, and caps the series count at
 * METRICS_MASTERNODE_MAX (default 150 = 108 active + standby headroom).
 * Each source degrades independently: a missing table drops that metric, it is
 * never exported as 0 (lib/measured-contract.ts rule).
 */
import { query } from './db';
import {
  latestMasternodeSnapshots,
  penaltyCounts,
  rewardTotalsXdc,
} from './db/queries/masternode-metrics';
import { recentSealingRows } from './db/queries/sealing-stats';
import { setMasternodeSeries, setMissedSealGauges, type MasternodeSeriesRow } from './metrics';
import { analyzeMissedSeals } from './consensus-alert-inputs';
import { logger } from './logger';

export const DEFAULT_MASTERNODE_SERIES_CAP = 150;
export const MASTERNODE_METRICS_TTL_MS = 15_000;

export function masternodeMetricsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.METRICS_MASTERNODE_ENABLED === 'true';
}

export function masternodeSeriesCap(env: Record<string, string | undefined> = process.env): number {
  const n = Number(env.METRICS_MASTERNODE_MAX);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MASTERNODE_SERIES_CAP;
}

const STATUS_VALUE: Record<string, number> = { active: 1, standby: 0, penalized: -1 };

let lastRefresh = 0;
let inflight: Promise<void> | null = null;

async function optional<T>(label: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (err) {
    logger.warn(`[masternode-metrics] ${label} unavailable`, {
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

async function collect(cap: number): Promise<void> {
  const exec = (sql: string, params?: any[]) => query(sql, params);
  const snaps = await latestMasternodeSnapshots(exec, cap);
  const set = snaps.rows.slice(0, cap);
  const addresses = set.map((r) => r.address);

  const [rewards, penalties, sealing] = await Promise.all([
    optional('reward_ledger', () => rewardTotalsXdc(exec, addresses)),
    optional('penalty_events', () => penaltyCounts(exec, addresses)),
    optional('sealing_stats', () => recentSealingRows(exec, 10)),
  ]);
  const rewardBy = new Map(rewards?.rows.map((r) => [r.address, Number(r.rewards_xdc)]));
  const penaltyBy = new Map(penalties?.rows.map((r) => [r.address, Number(r.penalties)]));

  // Latest epoch with sealing stats drives signing_rate / round_timeouts.
  const sealRows = (sealing?.rows ?? []).map((r) => ({
    epoch: Number(r.epoch),
    address: String(r.masternode).toLowerCase(),
    assigned: Number(r.assigned_slots),
    missed: Number(r.missed_slots),
  }));
  const latestSealEpoch = sealRows.reduce((m, r) => Math.max(m, r.epoch), -1);
  const sealBy = new Map(sealRows.filter((r) => r.epoch === latestSealEpoch).map((r) => [r.address, r]));

  const inSet = new Set(addresses);
  const rows: MasternodeSeriesRow[] = set.map((s) => {
    const seal = sealBy.get(s.address);
    return {
      address: s.address,
      status: STATUS_VALUE[s.status],
      stakeXdc: s.stake_xdc == null ? undefined : Number(s.stake_xdc),
      rewardsTotal: rewardBy.get(s.address),
      // A missing penalty row means zero events only when the table was readable.
      penalties: penalties ? penaltyBy.get(s.address) ?? 0 : undefined,
      signingRate: seal && seal.assigned > 0 ? ((seal.assigned - seal.missed) / seal.assigned) * 100 : undefined,
      roundTimeouts: seal ? seal.missed : undefined,
      epoch: s.epoch == null ? undefined : Number(s.epoch),
    };
  });
  const first = set[0];
  setMasternodeSeries(rows, {
    epoch: first?.epoch == null ? null : Number(first.epoch),
    round: first?.round == null ? null : Number(first.round),
  });

  if (sealRows.length > 0) {
    const analysis = analyzeMissedSeals(sealRows);
    setMissedSealGauges(
      [...analysis.summaries.values()]
        .filter((s) => inSet.has(s.address))
        .map((s) => ({ address: s.address, streak: s.streak, soloMissEpochs: s.soloMissEpochs }))
    );
  }
}

/** Refresh the masternode series if enabled and the 15 s cache expired. Never throws. */
export async function refreshMasternodeMetrics(
  now: number = Date.now(),
  env: Record<string, string | undefined> = process.env
): Promise<void> {
  if (!masternodeMetricsEnabled(env)) return;
  if (now - lastRefresh < MASTERNODE_METRICS_TTL_MS) return;
  if (inflight) return inflight;
  inflight = collect(masternodeSeriesCap(env))
    .then(() => {
      lastRefresh = now;
    })
    .catch((err) => {
      logger.warn('[masternode-metrics] refresh failed; serving previous series', {
        message: err instanceof Error ? err.message : String(err),
      });
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** Test helper. */
export function resetMasternodeMetricsCache(): void {
  lastRefresh = 0;
  inflight = null;
}
