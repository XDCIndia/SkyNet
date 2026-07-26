/**
 * Masternode lifecycle tracker + operator portfolio rollup (Issue #743).
 *
 * Two concerns:
 *
 * 1. Resignation/unbonding countdown (migration 171): when an operator
 *    resigns a masternode, the stake enters the XDC 30-day unlock window.
 *    This module records resignations, computes the countdown to the end of
 *    the window, flips entries to `withdrawable` when the window completes,
 *    and fires a one-shot alert so operators do not have to watch block
 *    explorers manually. `unlock_at` is stored per row so historical
 *    entries stay correct if the unbonding period is reconfigured
 *    (UNBONDING_PERIOD_DAYS env, default 30).
 *
 * 2. Operator portfolio rollup: a single ops view aggregating uptime,
 *    rewards, and active alerts across all masternodes attributed to one
 *    operator (attribution reuses the #646 operator registry / clustering).
 *    This is the operator's own operational view of their fleet — distinct
 *    from #646's diversity/concentration analysis.
 *
 * Degradation contract (mirrors lib/operator-attribution.ts): DB failures
 * caused by a missing migration 171 (undefined table, SQLSTATE 42P01)
 * return null/[] so API callers can answer with `persisted: false` instead
 * of a 500. Portfolio inputs from optional sources (reward ledger, alerts)
 * degrade independently to null.
 */

import { queryAll, queryOne } from './db';
import { logger } from './logger';
import { normalizeAddress } from './operator-attribution';
import { weiToXdcString } from './reward-ledger';

export { normalizeAddress };

// ---------------------------------------------------------------------------
// Constants / config
// ---------------------------------------------------------------------------

export const DEFAULT_UNBONDING_PERIOD_DAYS = 30;
export const MAX_UNBONDING_PERIOD_DAYS = 365;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type LifecycleStatus = 'unbonding' | 'withdrawable' | 'withdrawn' | 'cancelled';
export const LIFECYCLE_STATUSES: LifecycleStatus[] = [
  'unbonding',
  'withdrawable',
  'withdrawn',
  'cancelled',
];

/**
 * Unbonding window length in days: the time between resignation and the
 * stake becoming withdrawable. Env override UNBONDING_PERIOD_DAYS;
 * default 30 (XDC's unlock window).
 */
export function getUnbondingPeriodDays(): number {
  const raw = process.env.UNBONDING_PERIOD_DAYS;
  if (raw != null && raw !== '') {
    const parsed = parseFloat(raw);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= MAX_UNBONDING_PERIOD_DAYS) {
      return parsed;
    }
  }
  return DEFAULT_UNBONDING_PERIOD_DAYS;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface LifecycleRecord {
  address: string; // 0x-prefixed lowercase
  owner: string | null;
  operatorSlug: string | null;
  stakeWei: string | null;
  resignedAt: string; // ISO
  unlockAt: string; // ISO
  status: LifecycleStatus;
  withdrawnAt: string | null;
}

export interface UnbondingCountdown {
  /** 'unbonding' while the window runs, 'withdrawable' once it completes. */
  state: 'unbonding' | 'withdrawable';
  /** Milliseconds until unlock; 0 once the window has completed. */
  remainingMs: number;
  /** Whole days remaining, rounded up; 0 once withdrawable. */
  remainingDays: number;
  /** Share of the window elapsed, 0–100 with one decimal. */
  elapsedPct: number;
}

export interface UnbondingEntry extends LifecycleRecord {
  countdown: UnbondingCountdown;
}

// ---------------------------------------------------------------------------
// Pure countdown helpers (unit-testable)
// ---------------------------------------------------------------------------

/** unlock time = resignedAt + periodDays. */
export function computeUnlockAt(resignedAt: Date, periodDays: number): Date {
  return new Date(resignedAt.getTime() + periodDays * MS_PER_DAY);
}

/**
 * Countdown to the end of the unbonding window. Entries whose stored status
 * is 'withdrawn' or 'cancelled' still get a countdown reflecting the clock,
 * but API surfaces keep their stored status — the countdown here only
 * describes the unlock window itself.
 */
export function computeUnbondingCountdown(
  resignedAt: Date,
  unlockAt: Date,
  now: Date = new Date(),
): UnbondingCountdown {
  const totalMs = Math.max(unlockAt.getTime() - resignedAt.getTime(), 0);
  const remainingMs = Math.max(unlockAt.getTime() - now.getTime(), 0);
  const elapsedMs = Math.max(now.getTime() - resignedAt.getTime(), 0);
  const elapsedPct =
    totalMs > 0 ? Math.min(100, Math.round((elapsedMs / totalMs) * 1000) / 10) : 100;
  return {
    state: remainingMs > 0 ? 'unbonding' : 'withdrawable',
    remainingMs,
    remainingDays: remainingMs > 0 ? Math.ceil(remainingMs / MS_PER_DAY) : 0,
    elapsedPct,
  };
}

/** Attach a live countdown to a stored record. */
export function withCountdown(record: LifecycleRecord, now: Date = new Date()): UnbondingEntry {
  return {
    ...record,
    countdown: computeUnbondingCountdown(new Date(record.resignedAt), new Date(record.unlockAt), now),
  };
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

export interface ResignationInput {
  address?: unknown;
  owner?: unknown;
  operator?: unknown;
  resignedAt?: unknown;
  stakeWei?: unknown;
}

export interface ResignationValidationResult {
  valid: boolean;
  error?: string;
  value?: {
    address: string;
    owner: string | null;
    operatorSlug: string | null;
    resignedAt: Date;
    stakeWei: string | null;
  };
}

function optionalAddress(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string') return undefined as unknown as null;
  const normalized = normalizeAddress(value);
  return normalized === '' ? null : normalized;
}

function isHexAddress(value: string): boolean {
  return /^0x[0-9a-f]{40}$/.test(value);
}

/**
 * Validate a resignation record. `address` (the masternode candidate /
 * coinbase) is required; `resignedAt` defaults to now; `stakeWei` must be a
 * non-negative integer string when present.
 */
export function validateResignationInput(input: ResignationInput): ResignationValidationResult {
  if (input == null || typeof input !== 'object') {
    return { valid: false, error: 'Request body must be an object' };
  }

  const address = optionalAddress(input.address);
  if (address === undefined || address == null) {
    return { valid: false, error: 'address is required' };
  }
  if (!isHexAddress(address)) {
    return { valid: false, error: 'address must be a 20-byte hex address' };
  }

  const owner = optionalAddress(input.owner);
  if (owner === undefined) return { valid: false, error: 'owner must be a string' };
  if (owner != null && !isHexAddress(owner)) {
    return { valid: false, error: 'owner must be a 20-byte hex address' };
  }

  let operatorSlug: string | null = null;
  if (input.operator != null) {
    if (typeof input.operator !== 'string') {
      return { valid: false, error: 'operator must be a string' };
    }
    const trimmed = input.operator.trim().toLowerCase();
    operatorSlug = trimmed === '' ? null : trimmed;
  }

  let resignedAt = new Date();
  if (input.resignedAt != null) {
    if (typeof input.resignedAt !== 'string' && !(input.resignedAt instanceof Date)) {
      return { valid: false, error: 'resignedAt must be an ISO timestamp string' };
    }
    const parsed = new Date(input.resignedAt as string);
    if (Number.isNaN(parsed.getTime())) {
      return { valid: false, error: 'resignedAt must be a valid timestamp' };
    }
    resignedAt = parsed;
  }

  let stakeWei: string | null = null;
  if (input.stakeWei != null) {
    const raw = typeof input.stakeWei === 'number' ? String(input.stakeWei) : input.stakeWei;
    if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
      return { valid: false, error: 'stakeWei must be a non-negative integer (wei string)' };
    }
    stakeWei = raw.trim();
  }

  return { valid: true, value: { address, owner, operatorSlug, resignedAt, stakeWei } };
}

// ---------------------------------------------------------------------------
// Portfolio rollup (pure)
// ---------------------------------------------------------------------------

/** Per-node inputs for the rollup, collected by the DB layer. */
export interface PortfolioNodeInput {
  nodeKey: string;
  coinbase: string | null;
  /** Latest reported uptime (0–100); null when unknown. */
  uptimePercent: number | null;
  /** All-time rewards, wei string; null when the reward ledger is absent. */
  totalRewardWei: string | null;
  /** Currently active alerts for this node; null when unavailable. */
  activeAlerts: number | null;
  /** Lifecycle entries for this node's coinbase. */
  lifecycle: UnbondingEntry[];
}

export interface PortfolioNode {
  nodeKey: string;
  coinbase: string | null;
  uptimePercent: number | null;
  totalRewardWei: string | null;
  activeAlerts: number | null;
  lifecycle: UnbondingEntry[];
}

export interface OperatorPortfolio {
  operatorSlug: string;
  nodeCount: number;
  /** Mean uptime across nodes with a known value; null when none report. */
  avgUptimePercent: number | null;
  /** Summed rewards across nodes with ledger data; null when ledger absent. */
  totalRewardWei: string | null;
  /** Summed active alerts; null when the alerts source is unavailable. */
  activeAlerts: number | null;
  /** Entries still inside the unlock window. */
  unbondingCount: number;
  /** Entries whose unlock window has completed (funds withdrawable). */
  withdrawableCount: number;
  nodes: PortfolioNode[];
}

/**
 * Aggregate per-node inputs into the operator portfolio. An operator with
 * no resigning masternodes simply has empty lifecycle lists and zero
 * unbonding/withdrawable counts.
 */
export function rollupPortfolio(operatorSlug: string, nodes: PortfolioNodeInput[]): OperatorPortfolio {
  const uptimes = nodes
    .map(n => n.uptimePercent)
    .filter((u): u is number => u != null && Number.isFinite(u));

  const rewardWei = nodes.map(n => n.totalRewardWei).filter((w): w is string => w != null);
  const totalRewardWei =
    rewardWei.length === 0
      ? null
      : rewardWei.reduce((sum, w) => sum + BigInt(w), 0n).toString();

  const alertCounts = nodes.map(n => n.activeAlerts).filter((c): c is number => c != null);

  const allLifecycle = nodes.flatMap(n => n.lifecycle);
  const unbondingCount = allLifecycle.filter(
    e => e.status === 'unbonding' && e.countdown.state === 'unbonding',
  ).length;
  const withdrawableCount = allLifecycle.filter(
    e => e.status === 'withdrawable' || (e.status === 'unbonding' && e.countdown.state === 'withdrawable'),
  ).length;

  return {
    operatorSlug,
    nodeCount: nodes.length,
    avgUptimePercent:
      uptimes.length > 0
        ? Math.round((uptimes.reduce((a, b) => a + b, 0) / uptimes.length) * 100) / 100
        : null,
    totalRewardWei,
    activeAlerts: alertCounts.length > 0 ? alertCounts.reduce((a, b) => a + b, 0) : null,
    unbondingCount,
    withdrawableCount,
    nodes: nodes.map(n => ({ ...n })),
  };
}

// ---------------------------------------------------------------------------
// Persistence (migration 171)
// ---------------------------------------------------------------------------

interface LifecycleRow {
  id: string | number;
  address: string;
  owner: string | null;
  operator_slug: string | null;
  stake_wei: string | null;
  resigned_at: string;
  unlock_at: string;
  status: LifecycleStatus;
  withdrawn_at: string | null;
}

function rowToRecord(r: LifecycleRow): LifecycleRecord {
  return {
    address: r.address,
    owner: r.owner,
    operatorSlug: r.operator_slug,
    stakeWei: r.stake_wei != null ? String(r.stake_wei) : null,
    resignedAt: new Date(r.resigned_at).toISOString(),
    unlockAt: new Date(r.unlock_at).toISOString(),
    status: r.status,
    withdrawnAt: r.withdrawn_at != null ? new Date(r.withdrawn_at).toISOString() : null,
  };
}

function isUndefinedTableError(error: unknown): boolean {
  return (error as { code?: string })?.code === '42P01';
}

/**
 * Probe whether migration 171 has been applied. Used by API routes to set
 * the `persisted` degradation flag.
 */
export async function lifecycleTableAvailable(): Promise<boolean> {
  try {
    const row = await queryOne<{ reg: string | null }>(
      `SELECT to_regclass('skynet.masternode_lifecycle') AS reg`,
    );
    return row?.reg != null;
  } catch {
    return false;
  }
}

/**
 * Record (or refresh) a resignation. One row per address: re-resigning
 * after a withdrawal starts a fresh cycle. unlock_at is computed from the
 * configured unbonding period at write time. Returns the stored record, or
 * null when migration 171 has not been applied.
 */
export async function recordResignation(input: {
  address: string;
  owner: string | null;
  operatorSlug: string | null;
  resignedAt: Date;
  stakeWei: string | null;
}): Promise<LifecycleRecord | null> {
  const unlockAt = computeUnlockAt(input.resignedAt, getUnbondingPeriodDays());
  try {
    const row = await queryOne<LifecycleRow>(
      `INSERT INTO skynet.masternode_lifecycle
         (address, owner, operator_slug, stake_wei, resigned_at, unlock_at, status, withdrawn_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'unbonding', NULL)
       ON CONFLICT (address) DO UPDATE SET
         owner         = COALESCE(EXCLUDED.owner, skynet.masternode_lifecycle.owner),
         operator_slug = COALESCE(EXCLUDED.operator_slug, skynet.masternode_lifecycle.operator_slug),
         stake_wei     = COALESCE(EXCLUDED.stake_wei, skynet.masternode_lifecycle.stake_wei),
         resigned_at   = EXCLUDED.resigned_at,
         unlock_at     = EXCLUDED.unlock_at,
         status        = 'unbonding',
         withdrawn_at  = NULL,
         updated_at    = NOW()
       RETURNING id, address, owner, operator_slug, stake_wei, resigned_at, unlock_at, status, withdrawn_at`,
      [input.address, input.owner, input.operatorSlug, input.stakeWei, input.resignedAt, unlockAt],
    );
    return row ? rowToRecord(row) : null;
  } catch (error) {
    if (!isUndefinedTableError(error)) throw error;
    logger.warn('[MasternodeLifecycle] Table unavailable (migration 171?)', {
      error: (error as Error).message,
    });
    return null;
  }
}

export interface LifecycleFilters {
  operatorSlug?: string;
  addresses?: string[];
  /** When false (default), withdrawn/cancelled entries are excluded. */
  includeFinished?: boolean;
}

/**
 * List lifecycle entries with live countdowns, soonest unlock first.
 * Returns null when migration 171 has not been applied.
 */
export async function listLifecycleEntries(
  filters: LifecycleFilters = {},
  now: Date = new Date(),
): Promise<UnbondingEntry[] | null> {
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (!filters.includeFinished) {
    conditions.push(`status IN ('unbonding', 'withdrawable')`);
  }
  if (filters.operatorSlug != null) {
    params.push(filters.operatorSlug);
    conditions.push(`operator_slug = $${params.length}`);
  }
  if (filters.addresses != null && filters.addresses.length > 0) {
    params.push(filters.addresses);
    conditions.push(`address = ANY($${params.length})`);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  try {
    const rows = await queryAll<LifecycleRow>(
      `SELECT id, address, owner, operator_slug, stake_wei, resigned_at, unlock_at, status, withdrawn_at
         FROM skynet.masternode_lifecycle
         ${where}
        ORDER BY unlock_at ASC`,
      params,
    );
    return rows.map(r => withCountdown(rowToRecord(r), now));
  } catch (error) {
    if (!isUndefinedTableError(error)) throw error;
    logger.warn('[MasternodeLifecycle] Table unavailable (migration 171?)', {
      error: (error as Error).message,
    });
    return null;
  }
}

/**
 * Mark an entry withdrawn (operator confirmed the funds were claimed).
 * Returns false when no active entry exists for the address or persistence
 * is unavailable — callers probe lifecycleTableAvailable() to distinguish.
 */
export async function markWithdrawn(address: string): Promise<boolean> {
  try {
    const row = await queryOne<{ address: string }>(
      `UPDATE skynet.masternode_lifecycle
          SET status = 'withdrawn', withdrawn_at = NOW(), updated_at = NOW()
        WHERE address = $1 AND status IN ('unbonding', 'withdrawable')
        RETURNING address`,
      [normalizeAddress(address)],
    );
    return row != null;
  } catch (error) {
    if (!isUndefinedTableError(error)) throw error;
    logger.warn('[MasternodeLifecycle] Table unavailable (migration 171?)', {
      error: (error as Error).message,
    });
    return false;
  }
}

/**
 * Flip entries whose unlock window has completed to 'withdrawable' and fire
 * a one-shot alert per entry (deduped by fingerprint) so the completion is
 * surfaced to operators. Called lazily from the read path. Returns the
 * addresses that transitioned; empty when none were due or persistence is
 * unavailable.
 */
export async function completeDueUnbonding(now: Date = new Date()): Promise<string[]> {
  let rows: LifecycleRow[];
  try {
    rows = await queryAll<LifecycleRow>(
      `UPDATE skynet.masternode_lifecycle
          SET status = 'withdrawable', updated_at = NOW()
        WHERE status = 'unbonding' AND unlock_at <= $1
        RETURNING id, address, owner, operator_slug, stake_wei, resigned_at, unlock_at, status, withdrawn_at`,
      [now],
    );
  } catch (error) {
    if (!isUndefinedTableError(error)) throw error;
    logger.warn('[MasternodeLifecycle] Table unavailable (migration 171?)', {
      error: (error as Error).message,
    });
    return [];
  }

  for (const row of rows) {
    const record = rowToRecord(row);
    const stake = record.stakeWei != null ? ` (${weiToXdcString(record.stakeWei)} XDC)` : '';
    try {
      await queryOne(
        `INSERT INTO skynet.alerts
           (node_id, node_name, rule_type, severity, title, message, status, fingerprint, triggered_at)
         VALUES (NULL, $1, 'unbonding_complete', 'info', $2, $3, 'active', $4, NOW())
         ON CONFLICT DO NOTHING`,
        [
          record.address,
          `Unbonding complete: ${record.address}`,
          `Masternode ${record.address}${record.operatorSlug ? ` (operator ${record.operatorSlug})` : ''} ` +
            `finished its unbonding window on ${record.unlockAt.slice(0, 10)} — stake${stake} is now withdrawable.`,
          `unbonding-complete:${record.address}:${record.unlockAt.slice(0, 10)}`,
        ],
      );
    } catch (error) {
      // The alerts table is shared infrastructure; never let alert delivery
      // break the status transition itself.
      logger.warn('[MasternodeLifecycle] Failed to fire unbonding-complete alert', {
        address: record.address,
        error: (error as Error).message,
      });
    }
  }

  return rows.map(r => r.address);
}

// ---------------------------------------------------------------------------
// Portfolio DB collection
// ---------------------------------------------------------------------------

/**
 * Collect per-node portfolio inputs for the nodes attributed to an
 * operator. Each optional source (uptime from v_stats_nodes, rewards from
 * the reward ledger, active alerts) degrades independently to null so one
 * missing table never blanks the whole portfolio.
 */
export async function collectPortfolioNodeInputs(
  operatorSlug: string,
  attributedNodes: { nodeKey: string }[],
  now: Date = new Date(),
): Promise<PortfolioNodeInput[]> {
  const nodeKeys = attributedNodes.map(n => n.nodeKey);
  if (nodeKeys.length === 0) return [];

  // Latest uptime + coinbase per node (v_stats_nodes is a core view).
  let infoRows: { name: string; coinbase: string | null; uptime_percent: string | number | null }[] = [];
  try {
    infoRows = await queryAll(
      `SELECT name, coinbase, uptime_percent
         FROM skynet.v_stats_nodes
        WHERE name = ANY($1)`,
      [nodeKeys],
    );
  } catch (error) {
    logger.warn('[MasternodeLifecycle] Node info unavailable for portfolio', {
      error: (error as Error).message,
    });
  }
  const infoByName = new Map(infoRows.map(r => [(r.name as string).toLowerCase(), r]));

  const coinbases = nodeKeys
    .map(k => normalizeAddress(infoByName.get(k)?.coinbase))
    .filter(c => c !== '');

  // All-time rewards per coinbase (migration 117; degrade to null).
  let rewardsByAddress: Map<string, string> | null = null;
  if (coinbases.length > 0) {
    try {
      const rows = await queryAll<{ address: string; total: string | null }>(
        `SELECT address, SUM(reward_wei)::text AS total
           FROM skynet.reward_ledger
          WHERE address = ANY($1)
          GROUP BY address`,
        [coinbases],
      );
      rewardsByAddress = new Map(rows.map(r => [normalizeAddress(r.address), r.total ?? '0']));
    } catch (error) {
      if (!isUndefinedTableError(error)) throw error;
      logger.warn('[MasternodeLifecycle] Reward ledger unavailable for portfolio', {
        error: (error as Error).message,
      });
    }
  }

  // Active alerts per node name (core table; degrade to null).
  let alertsByNode: Map<string, number> | null = null;
  try {
    const rows = await queryAll<{ node_name: string; count: string }>(
      `SELECT node_name, COUNT(*) AS count
         FROM skynet.alerts
        WHERE node_name = ANY($1) AND status = 'active'
        GROUP BY node_name`,
      [nodeKeys],
    );
    alertsByNode = new Map(rows.map(r => [(r.node_name as string).toLowerCase(), Number(r.count)]));
  } catch (error) {
    if (!isUndefinedTableError(error)) throw error;
    logger.warn('[MasternodeLifecycle] Alerts unavailable for portfolio', {
      error: (error as Error).message,
    });
  }

  // Lifecycle entries for the operator's masternode coinbases OR recorded
  // against the operator slug (migration 171; degrade to empty).
  const [bySlug, byAddress] = await Promise.all([
    listLifecycleEntries({ operatorSlug, includeFinished: true }, now),
    coinbases.length > 0
      ? listLifecycleEntries({ addresses: coinbases, includeFinished: true }, now)
      : Promise.resolve([] as UnbondingEntry[] | null),
  ]);
  const lifecycle: UnbondingEntry[] = [];
  const seenLifecycle = new Set<string>();
  for (const entry of [...(bySlug ?? []), ...(byAddress ?? [])]) {
    const key = `${entry.address}:${entry.resignedAt}`;
    if (seenLifecycle.has(key)) continue;
    seenLifecycle.add(key);
    lifecycle.push(entry);
  }
  const lifecycleByAddress = new Map<string, UnbondingEntry[]>();
  for (const entry of lifecycle) {
    const list = lifecycleByAddress.get(entry.address) ?? [];
    list.push(entry);
    lifecycleByAddress.set(entry.address, list);
  }
  // Entries recorded against the operator slug but not matching a current
  // coinbase (e.g. node renamed) still surface under a synthetic node row.
  const matchedAddresses = new Set(coinbases);

  const inputs: PortfolioNodeInput[] = nodeKeys.map(nodeKey => {
    const info = infoByName.get(nodeKey);
    const coinbase = normalizeAddress(info?.coinbase) || null;
    const uptimeRaw = info?.uptime_percent;
    const uptimePercent =
      uptimeRaw == null || Number.isNaN(Number(uptimeRaw)) ? null : Number(uptimeRaw);
    return {
      nodeKey,
      coinbase,
      uptimePercent,
      totalRewardWei:
        rewardsByAddress == null || coinbase == null
          ? null
          : rewardsByAddress.get(coinbase) ?? '0',
      activeAlerts: alertsByNode == null ? null : alertsByNode.get(nodeKey) ?? 0,
      lifecycle: coinbase != null ? lifecycleByAddress.get(coinbase) ?? [] : [],
    };
  });

  for (const entry of lifecycle) {
    if (!matchedAddresses.has(entry.address)) {
      inputs.push({
        nodeKey: entry.address,
        coinbase: entry.address,
        uptimePercent: null,
        totalRewardWei: rewardsByAddress == null ? null : rewardsByAddress.get(entry.address) ?? '0',
        activeAlerts: alertsByNode == null ? null : alertsByNode.get(entry.address) ?? 0,
        lifecycle: [entry],
      });
    }
  }

  return inputs;
}

/**
 * Full portfolio for one operator: collect inputs, then roll up.
 * `attributedNodes` comes from the #646 attribution layer (callers filter
 * the attributions for this operator's slug).
 */
export async function buildOperatorPortfolio(
  operatorSlug: string,
  attributedNodes: { nodeKey: string }[],
  now: Date = new Date(),
): Promise<OperatorPortfolio> {
  const inputs = await collectPortfolioNodeInputs(operatorSlug, attributedNodes, now);
  return rollupPortfolio(operatorSlug, inputs);
}
