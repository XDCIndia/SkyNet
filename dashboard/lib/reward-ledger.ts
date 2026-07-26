/**
 * Operator Reward Ledger (Epic #477)
 *
 * Per-masternode reward accounting at epoch granularity. XDPoS epochs are
 * 900 blocks; at each epoch checkpoint block the chain distributes rewards,
 * observable via the `XDPoS_getRewardByHash` RPC on the checkpoint block
 * hash. Observed rewards are persisted to skynet.reward_ledger (migration
 * 117) so the ledger survives RPC outages and can power CSV / tax exports.
 *
 * Degradation contract (XDC_RPC_URL is known to break upstream):
 *  - Chain fetch failures throw — callers (API route) catch and serve the
 *    persisted ledger with `chainAvailable: false`.
 *  - DB failures (e.g. migration 117 not applied yet) return null so
 *    callers can answer with `persisted: false` instead of a 500.
 *  - USD valuation is optional: XDC_PRICE_USD env override wins, then the
 *    public CoinGecko price (short timeout, cached); when both are
 *    unavailable all `rewardUsd` fields are null and `usdAvailable` is
 *    false.
 */

import { queryAll } from './db';
import { logger } from './logger';
import { getRpcUrl } from './rpc';

export const EPOCH_LENGTH = 900;

export type RewardSource = 'chain' | 'estimated';

export interface EpochReward {
  address: string; // 0x-prefixed lowercase
  epoch: number;
  checkpointBlock: number;
  rewardWei: string; // decimal wei string (no precision loss)
  source: RewardSource;
  recordedAt?: string;
}

export interface RewardTotals {
  totalRewardWei: string;
  totalRewardXdc: string;
  totalRewardUsd: string | null;
  epochCount: number;
  firstEpoch: number | null;
  lastEpoch: number | null;
}

export interface RewardListFilters {
  limit?: number;
  offset?: number;
  sinceEpoch?: number;
  untilEpoch?: number;
}

/** Normalize a 0x/xdc address to lowercase 0x-prefixed form. */
export function normalizeAddress(address: string): string {
  return address.toLowerCase().replace(/^xdc/, '0x');
}

/** First block of an epoch (the XDPoS checkpoint block). */
export function checkpointBlockForEpoch(epoch: number): number {
  return epoch * EPOCH_LENGTH;
}

/**
 * Convert a decimal wei string to an XDC string with up to 4 decimal
 * places, using bigint arithmetic only (no float precision loss).
 */
export function weiToXdcString(wei: string): string {
  const value = BigInt(wei);
  const whole = value / 10n ** 18n;
  const frac = (value % 10n ** 18n) / 10n ** 14n; // 4 decimals, truncated
  return frac === 0n ? whole.toString() : `${whole}.${frac.toString().padStart(4, '0').replace(/0+$/, '')}`;
}

/** Sum decimal wei strings with bigint arithmetic. */
export function sumRewardWei(amounts: string[]): string {
  return amounts.reduce((acc, w) => acc + BigInt(w), 0n).toString();
}

/**
 * USD value for a wei amount at a given XDC/USD price. Returns a string
 * with 2 decimals, or null when inputs are not usable (never throws).
 */
export function rewardWeiToUsd(wei: string, priceUsd: number | null): string | null {
  if (priceUsd == null || !Number.isFinite(priceUsd) || priceUsd <= 0) return null;
  try {
    const xdc = Number(BigInt(wei)) / 1e18;
    if (!Number.isFinite(xdc)) return null;
    return (xdc * priceUsd).toFixed(2);
  } catch {
    return null;
  }
}

/** Compute aggregate totals over ledger rows (pure — unit-testable). */
export function computeRewardTotals(
  rows: Pick<EpochReward, 'epoch' | 'rewardWei'>[],
  priceUsd: number | null = null,
): RewardTotals {
  const totalWei = sumRewardWei(rows.map((r) => r.rewardWei));
  const epochs = rows.map((r) => r.epoch);
  return {
    totalRewardWei: totalWei,
    totalRewardXdc: weiToXdcString(totalWei),
    totalRewardUsd: rewardWeiToUsd(totalWei, priceUsd),
    epochCount: rows.length,
    firstEpoch: epochs.length ? Math.min(...epochs) : null,
    lastEpoch: epochs.length ? Math.max(...epochs) : null,
  };
}

// ---------------------------------------------------------------------------
// CSV export
// ---------------------------------------------------------------------------

export const REWARD_CSV_HEADERS = [
  'address',
  'epoch',
  'checkpoint_block',
  'reward_wei',
  'reward_xdc',
  'reward_usd',
  'source',
  'recorded_at',
] as const;

/** Escape one CSV field per RFC 4180 (quotes, commas, CR/LF). */
export function csvEscapeField(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/** Serialize one ledger row to a CSV line (no trailing newline). */
export function rewardRowToCsvLine(row: EpochReward, rewardUsd: string | null): string {
  return [
    row.address,
    String(row.epoch),
    String(row.checkpointBlock),
    row.rewardWei,
    weiToXdcString(row.rewardWei),
    rewardUsd ?? '',
    row.source,
    row.recordedAt ?? '',
  ]
    .map(csvEscapeField)
    .join(',');
}

/** Build a full CSV document (header + rows + optional totals row). */
export function buildRewardsCsv(rows: EpochReward[], priceUsd: number | null = null): string {
  const lines: string[] = [REWARD_CSV_HEADERS.join(',')];
  for (const row of rows) {
    lines.push(rewardRowToCsvLine(row, rewardWeiToUsd(row.rewardWei, priceUsd)));
  }
  if (rows.length > 0) {
    const totals = computeRewardTotals(rows, priceUsd);
    lines.push(
      ['TOTAL', '', '', totals.totalRewardWei, totals.totalRewardXdc, totals.totalRewardUsd ?? '', '', '']
        .map(csvEscapeField)
        .join(','),
    );
  }
  return lines.join('\r\n') + '\r\n';
}

// ---------------------------------------------------------------------------
// Chain fetch (XDPoS_getRewardByHash at epoch checkpoints)
// ---------------------------------------------------------------------------

async function rpcCall(rpcUrl: string, method: string, params: unknown[]): Promise<unknown> {
  const response = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!response.ok) {
    throw new Error(`RPC error: ${response.status}`);
  }
  const data = (await response.json()) as { result?: unknown; error?: { message?: string } };
  if (data.error) {
    throw new Error(`RPC error: ${data.error.message ?? 'unknown'}`);
  }
  return data.result;
}

/**
 * Extract the reward (wei, decimal string) for `address` from an
 * XDPoS_getRewardByHash result. Tolerant of the result shapes seen across
 * XDC client versions:
 *   { rewards: { <addr>: "<hex|dec wei>" } }
 *   { rewards: { <addr>: { reward: "<hex|dec wei>", ... } } }
 *   { <addr>: "<hex|dec wei>" }            (bare map)
 * Returns null when the address has no reward entry (e.g. penalized epoch).
 */
export function parseEpochRewardForAddress(result: unknown, address: string): string | null {
  if (result == null || typeof result !== 'object') return null;
  const root = result as Record<string, unknown>;
  const rewards =
    root.rewards != null && typeof root.rewards === 'object'
      ? (root.rewards as Record<string, unknown>)
      : root;

  const target = normalizeAddress(address);
  for (const [key, value] of Object.entries(rewards)) {
    if (normalizeAddress(key) !== target) continue;
    const raw =
      value != null && typeof value === 'object'
        ? (value as Record<string, unknown>).reward
        : value;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return BigInt(Math.trunc(raw)).toString();
    }
    if (typeof raw === 'string') {
      try {
        return raw.startsWith('0x') ? BigInt(raw).toString() : BigInt(raw).toString();
      } catch {
        return null;
      }
    }
    return null;
  }
  return null;
}

/**
 * Fetch one epoch's reward for an address from chain data. Throws when the
 * RPC is unreachable — callers must degrade to the persisted ledger.
 */
export async function fetchEpochRewardFromChain(
  address: string,
  epoch: number,
  network?: string,
): Promise<EpochReward> {
  const rpcUrl = getRpcUrl(network);
  const checkpointBlock = checkpointBlockForEpoch(epoch);
  const blockTag = `0x${checkpointBlock.toString(16)}`;

  const block = (await rpcCall(rpcUrl, 'eth_getBlockByNumber', [blockTag, false])) as {
    hash?: string;
  } | null;
  if (!block?.hash) {
    throw new Error(`Checkpoint block ${checkpointBlock} (epoch ${epoch}) not found`);
  }

  const rewardResult = await rpcCall(rpcUrl, 'XDPoS_getRewardByHash', [block.hash]);
  const rewardWei = parseEpochRewardForAddress(rewardResult, address) ?? '0';

  return {
    address: normalizeAddress(address),
    epoch,
    checkpointBlock,
    rewardWei,
    source: 'chain',
  };
}

export interface RewardChainSyncResult {
  address: string;
  currentEpoch: number;
  rewards: EpochReward[];
  /** false when DB persistence was unavailable (e.g. migration 117 not applied) */
  persisted: boolean;
}

/**
 * Fetch rewards for the most recent `epochsBack` completed epochs and
 * persist them (idempotent via the (address, epoch) unique key). Throws
 * when the RPC is unreachable; DB failures are tolerated with
 * `persisted: false`.
 */
export async function syncRewardsFromChain(
  address: string,
  epochsBack = 10,
  network?: string,
): Promise<RewardChainSyncResult> {
  const rpcUrl = getRpcUrl(network);
  const target = normalizeAddress(address);

  const latestHex = (await rpcCall(rpcUrl, 'eth_blockNumber', [])) as string;
  const latestBlock = parseInt(latestHex, 16);
  // Only completed epochs: the current epoch's checkpoint may not be final.
  const currentEpoch = Math.floor(latestBlock / EPOCH_LENGTH) - 1;
  const fromEpoch = Math.max(currentEpoch - Math.max(epochsBack, 1) + 1, 0);

  const rewards: EpochReward[] = [];
  for (let epoch = fromEpoch; epoch <= currentEpoch; epoch++) {
    rewards.push(await fetchEpochRewardFromChain(target, epoch, network));
  }

  try {
    await recordEpochRewards(rewards);
    return { address: target, currentEpoch, rewards, persisted: true };
  } catch (error) {
    logger.warn('[RewardLedger] Persistence unavailable, serving chain-only data', {
      error: (error as Error).message,
    });
    return { address: target, currentEpoch, rewards, persisted: false };
  }
}

// ---------------------------------------------------------------------------
// Persistence (migration 117)
// ---------------------------------------------------------------------------

interface RewardLedgerRow {
  id: string;
  address: string;
  epoch: number;
  checkpoint_block: string;
  reward_wei: string;
  source: RewardSource;
  recorded_at: string;
}

function rowToEpochReward(r: RewardLedgerRow): EpochReward {
  return {
    address: r.address,
    epoch: r.epoch,
    checkpointBlock: Number(r.checkpoint_block),
    rewardWei: r.reward_wei,
    source: r.source,
    recordedAt: r.recorded_at,
  };
}

function isUndefinedTableError(error: unknown): boolean {
  return (error as { code?: string })?.code === '42P01';
}

/** Persist epoch rewards; idempotent via the (address, epoch) unique key. */
export async function recordEpochRewards(rewards: EpochReward[]): Promise<number> {
  let inserted = 0;
  for (const reward of rewards) {
    const rows = await queryAll<{ id: string }>(
      `INSERT INTO skynet.reward_ledger (address, epoch, checkpoint_block, reward_wei, source)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT ON CONSTRAINT reward_ledger_unique DO NOTHING
       RETURNING id`,
      [
        normalizeAddress(reward.address),
        reward.epoch,
        reward.checkpointBlock,
        reward.rewardWei,
        reward.source,
      ],
    );
    inserted += rows.length;
  }
  return inserted;
}

/**
 * List recorded rewards for an address, newest epoch first. Returns null
 * when the reward_ledger table has not been migrated yet, so callers can
 * answer with a graceful "persistence unavailable" payload.
 */
export async function listEpochRewards(
  address: string,
  filters: RewardListFilters = {},
): Promise<{ rewards: EpochReward[]; total: number } | null> {
  const limit = Math.min(Math.max(filters.limit ?? 30, 1), 500);
  const offset = Math.max(filters.offset ?? 0, 0);

  const where: string[] = ['address = $1'];
  const params: unknown[] = [normalizeAddress(address)];
  if (filters.sinceEpoch != null) {
    params.push(filters.sinceEpoch);
    where.push(`epoch >= $${params.length}`);
  }
  if (filters.untilEpoch != null) {
    params.push(filters.untilEpoch);
    where.push(`epoch <= $${params.length}`);
  }
  const whereClause = `WHERE ${where.join(' AND ')}`;

  try {
    const rows = await queryAll<RewardLedgerRow & { total_count: string }>(
      `SELECT id, address, epoch, checkpoint_block, reward_wei::text, source, recorded_at,
              COUNT(*) OVER () AS total_count
       FROM skynet.reward_ledger
       ${whereClause}
       ORDER BY epoch DESC, id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );

    return {
      rewards: rows.map(rowToEpochReward),
      total: rows.length > 0 ? Number(rows[0]?.total_count ?? 0) : 0,
    };
  } catch (error) {
    if (isUndefinedTableError(error)) return null;
    throw error;
  }
}

/**
 * Iterate ALL recorded rewards for an address in ascending-epoch order,
 * in pages, for streaming exports. Yields [] when the table is missing.
 */
export async function* iterateEpochRewards(
  address: string,
  pageSize = 500,
): AsyncGenerator<EpochReward> {
  let offset = 0;
  for (;;) {
    let rows: RewardLedgerRow[];
    try {
      rows = await queryAll<RewardLedgerRow>(
        `SELECT id, address, epoch, checkpoint_block, reward_wei::text, source, recorded_at
         FROM skynet.reward_ledger
         WHERE address = $1
         ORDER BY epoch ASC, id ASC
         LIMIT $2 OFFSET $3`,
        [normalizeAddress(address), pageSize, offset],
      );
    } catch (error) {
      if (isUndefinedTableError(error)) return;
      throw error;
    }
    if (rows.length === 0) return;
    for (const row of rows) yield rowToEpochReward(row);
    if (rows.length < pageSize) return;
    offset += rows.length;
  }
}

/** All-time totals for an address; null when the table is missing. */
export async function summarizeEpochRewards(address: string): Promise<{
  totalRewardWei: string;
  epochCount: number;
  firstEpoch: number | null;
  lastEpoch: number | null;
} | null> {
  try {
    const rows = await queryAll<{
      total_reward_wei: string | null;
      epoch_count: string;
      first_epoch: number | null;
      last_epoch: number | null;
    }>(
      `SELECT COALESCE(SUM(reward_wei), 0)::text AS total_reward_wei,
              COUNT(*) AS epoch_count,
              MIN(epoch) AS first_epoch,
              MAX(epoch) AS last_epoch
       FROM skynet.reward_ledger
       WHERE address = $1`,
      [normalizeAddress(address)],
    );
    const row = rows[0];
    return {
      totalRewardWei: row?.total_reward_wei ?? '0',
      epochCount: Number(row?.epoch_count ?? 0),
      firstEpoch: row?.first_epoch ?? null,
      lastEpoch: row?.last_epoch ?? null,
    };
  } catch (error) {
    if (isUndefinedTableError(error)) return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Optional USD price feed (degrades to null)
// ---------------------------------------------------------------------------

const PRICE_CACHE_TTL = 10 * 60 * 1000; // 10 minutes
let priceCache: { price: number; timestamp: number } | null = null;

/**
 * Current XDC/USD price. Precedence: XDC_PRICE_USD env override (operator
 * pin for tax exports), then CoinGecko's public simple/price endpoint with
 * a 3s timeout and 10-minute cache. Returns null when unavailable.
 */
export async function getXdcPriceUsd(): Promise<number | null> {
  const envPrice = process.env.XDC_PRICE_USD;
  if (envPrice) {
    const parsed = parseFloat(envPrice);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }

  if (priceCache && Date.now() - priceCache.timestamp < PRICE_CACHE_TTL) {
    return priceCache.price;
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    const response = await fetch(
      'https://api.coingecko.com/api/v3/simple/price?ids=xdc-network&vs_currencies=usd',
      { signal: controller.signal },
    );
    clearTimeout(timeout);
    if (!response.ok) return null;
    const data = (await response.json()) as { 'xdc-network'?: { usd?: number } };
    const price = data['xdc-network']?.usd;
    if (typeof price === 'number' && Number.isFinite(price) && price > 0) {
      priceCache = { price, timestamp: Date.now() };
      return price;
    }
    return null;
  } catch {
    return null;
  }
}
