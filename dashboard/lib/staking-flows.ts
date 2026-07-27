/**
 * Staking-contract flow metrics + masternode churn alerts (issue #675).
 *
 * Builds on the chain indexer (#679, migration 199), which already stores
 * ABI-decoded XDCValidator staking-contract events (Propose / Vote / Unvote /
 * Resign) in skynet.chain_logs. This module turns those events into:
 *
 * 1. Flow metrics over a rolling window: event counts, stake inflow
 *    (Propose + Vote caps), stake outflow (Unvote caps), net flow, and
 *    distinct actors/candidates.
 * 2. Masternode churn assessment: joins (Propose) and exits (Resign) of
 *    masternode candidates within the window. When join+exit churn meets a
 *    configurable threshold the assessment carries alert payloads which the
 *    DB layer fires into skynet.alerts (deduped by fingerprint, mirroring
 *    the masternode-lifecycle one-shot alert pattern from #743).
 *
 * Pure computation layer: the API route
 * (/api/v1/network/staking-flows) collects DB rows via
 * lib/staking-flows-db.ts and feeds them to buildStakingFlowReport() and
 * assessMasternodeChurn().
 */

import { normalizeStakeAddress } from './stake-concentration';

// ─── Constants / config ─────────────────────────────────────────────────────

/** XDCValidator staking/masternode contract (XDC mainnet, chain 50). */
export const STAKING_CONTRACT_ADDRESS = '0x0000000000000000000000000000000000000088';
export const STAKING_CHAIN_ID = 50;

export const DEFAULT_WINDOW_HOURS = 24;
export const MAX_WINDOW_HOURS = 24 * 30; // 720 h = 30 days
export const DEFAULT_CHURN_ALERT_THRESHOLD = 5;

export type StakingEventName = 'Propose' | 'Vote' | 'Unvote' | 'Resign';
export const STAKING_EVENT_NAMES: StakingEventName[] = ['Propose', 'Vote', 'Unvote', 'Resign'];

/**
 * Rolling metrics window in hours. Env override STAKING_FLOW_WINDOW_HOURS;
 * default 24, bounded to (0, 720].
 */
export function getStakingFlowWindowHours(): number {
  const raw = process.env.STAKING_FLOW_WINDOW_HOURS;
  if (raw != null && raw !== '') {
    const parsed = parseFloat(raw);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_WINDOW_HOURS) {
      return parsed;
    }
  }
  return DEFAULT_WINDOW_HOURS;
}

/**
 * Join+exit churn events within the window that trigger a masternode-churn
 * alert. Env override STAKING_CHURN_ALERT_THRESHOLD; default 5. Twice the
 * threshold escalates the alert to critical.
 */
export function getChurnAlertThreshold(): number {
  const raw = process.env.STAKING_CHURN_ALERT_THRESHOLD;
  if (raw != null && raw !== '') {
    const parsed = parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_CHURN_ALERT_THRESHOLD;
}

// ─── Inputs ─────────────────────────────────────────────────────────────────

export interface StakingFlowEvent {
  /** Decoded event name (Propose | Vote | Unvote | Resign). */
  eventName: string;
  /** Masternode candidate address, normalized; null when undecoded. */
  candidate: string | null;
  /** Acting address (voter for Vote/Unvote, owner for Resign); null when undecoded. */
  actor: string | null;
  /** Stake cap moved by the event, wei as a decimal string; null when absent. */
  capWei: string | null;
  blockNumber: number | null;
}

// ─── Report ─────────────────────────────────────────────────────────────────

export interface StakingChurn {
  /** Distinct candidates proposed (joined) in the window. */
  joins: number;
  /** Distinct candidates resigned (exited) in the window. */
  exits: number;
  /** joins + exits. */
  churnEvents: number;
  /** churnEvents normalized to a 24 h rate, two decimals. */
  churnRatePerDay: number;
}

export interface StakingFlowReport {
  generatedAt: string;
  chainId: number;
  stakingContract: string;
  windowHours: number;
  /** Window bounds (rolling, ending at generatedAt). */
  since: string;
  until: string;
  eventCount: number;
  proposeCount: number;
  voteCount: number;
  unvoteCount: number;
  resignCount: number;
  /** XDC staked into the contract (Propose + Vote caps), two decimals. */
  stakeInflowXdc: number;
  /** XDC unstaked via Unvote caps, two decimals. */
  stakeOutflowXdc: number;
  /** stakeInflowXdc − stakeOutflowXdc, two decimals. */
  netStakeFlowXdc: number;
  distinctActors: number;
  distinctCandidates: number;
  churn: StakingChurn;
}

// ─── Churn alerts ───────────────────────────────────────────────────────────

export type ChurnAlertSeverity = 'warning' | 'critical';

export interface ChurnAlert {
  kind: 'masternode_churn';
  severity: ChurnAlertSeverity;
  title: string;
  message: string;
  /** Dedupes the insert into skynet.alerts (one alert per hour bucket). */
  fingerprint: string;
}

export interface ChurnAssessment {
  threshold: number;
  churnEvents: number;
  exceeded: boolean;
  severity: ChurnAlertSeverity | 'none';
  alerts: ChurnAlert[];
}

// ─── Computation ────────────────────────────────────────────────────────────

function parseWei(capWei: string | null): bigint {
  if (capWei == null || capWei === '') return 0n;
  try {
    const value = BigInt(capWei);
    return value >= 0n ? value : 0n;
  } catch {
    return 0n;
  }
}

function weiToXdc(wei: bigint): number {
  return Math.round((Number(wei) / 1e18) * 100) / 100;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Aggregate decoded staking-contract events into windowed flow metrics and
 * a churn summary. Events with unknown names are ignored; undecoded caps
 * count as zero flow but the event still counts toward totals and churn
 * (falls back to raw event counts when no candidate address was decoded).
 */
export function buildStakingFlowReport(
  events: StakingFlowEvent[],
  opts: { now?: Date; windowHours?: number } = {}
): StakingFlowReport {
  const now = opts.now ?? new Date();
  const windowHours = opts.windowHours ?? DEFAULT_WINDOW_HOURS;
  const since = new Date(now.getTime() - windowHours * 60 * 60 * 1000);

  let proposeCount = 0;
  let voteCount = 0;
  let unvoteCount = 0;
  let resignCount = 0;
  let inflowWei = 0n;
  let outflowWei = 0n;
  const actors = new Set<string>();
  const candidates = new Set<string>();
  const joined = new Set<string>();
  const exited = new Set<string>();

  for (const e of events) {
    if (!STAKING_EVENT_NAMES.includes(e.eventName as StakingEventName)) continue;
    const cap = parseWei(e.capWei);
    const candidate = e.candidate ? normalizeStakeAddress(e.candidate) : '';
    const actor = e.actor ? normalizeStakeAddress(e.actor) : '';

    switch (e.eventName) {
      case 'Propose':
        proposeCount += 1;
        inflowWei += cap;
        if (candidate !== '') joined.add(candidate);
        break;
      case 'Vote':
        voteCount += 1;
        inflowWei += cap;
        break;
      case 'Unvote':
        unvoteCount += 1;
        outflowWei += cap;
        break;
      case 'Resign':
        resignCount += 1;
        if (candidate !== '') exited.add(candidate);
        break;
    }

    if (actor !== '') actors.add(actor);
    if (candidate !== '') candidates.add(candidate);
  }

  // Undecoded events carry no candidate address; fall back to raw event
  // counts so churn is never under-reported just because decoding failed.
  const joins = joined.size > 0 ? joined.size : proposeCount;
  const exits = exited.size > 0 ? exited.size : resignCount;
  const churnEvents = joins + exits;
  const stakeInflowXdc = weiToXdc(inflowWei);
  const stakeOutflowXdc = weiToXdc(outflowWei);

  return {
    generatedAt: now.toISOString(),
    chainId: STAKING_CHAIN_ID,
    stakingContract: STAKING_CONTRACT_ADDRESS,
    windowHours,
    since: since.toISOString(),
    until: now.toISOString(),
    eventCount: proposeCount + voteCount + unvoteCount + resignCount,
    proposeCount,
    voteCount,
    unvoteCount,
    resignCount,
    stakeInflowXdc,
    stakeOutflowXdc,
    netStakeFlowXdc: round2(stakeInflowXdc - stakeOutflowXdc),
    distinctActors: actors.size,
    distinctCandidates: candidates.size,
    churn: {
      joins,
      exits,
      churnEvents,
      churnRatePerDay: round2(churnEvents / (windowHours / 24)),
    },
  };
}

/**
 * Evaluate the churn summary against the alert threshold. When churn meets
 * the threshold a single alert payload is produced (critical at 2× the
 * threshold), fingerprinted per UTC hour bucket so repeated reads within
 * the same hour do not duplicate the alert row.
 */
export function assessMasternodeChurn(
  report: StakingFlowReport,
  opts: { threshold?: number } = {}
): ChurnAssessment {
  const threshold = opts.threshold ?? DEFAULT_CHURN_ALERT_THRESHOLD;
  const { joins, exits, churnEvents } = report.churn;
  const exceeded = churnEvents >= threshold;
  const severity: ChurnAlertSeverity | 'none' = !exceeded
    ? 'none'
    : churnEvents >= threshold * 2
      ? 'critical'
      : 'warning';

  const alerts: ChurnAlert[] = [];
  if (exceeded) {
    const hourBucket = report.until.slice(0, 13); // YYYY-MM-DDTHH
    alerts.push({
      kind: 'masternode_churn',
      severity: severity as ChurnAlertSeverity,
      title: `Masternode churn spike: ${churnEvents} joins/exits in ${report.windowHours}h`,
      message:
        `Staking contract ${report.stakingContract} recorded ${joins} masternode join(s) ` +
        `and ${exits} exit(s) over the last ${report.windowHours}h ` +
        `(${report.churn.churnRatePerDay}/day), meeting the churn alert threshold of ${threshold}.`,
      fingerprint: `masternode-churn:${hourBucket}`,
    });
  }

  return { threshold, churnEvents, exceeded, severity, alerts };
}
