/**
 * Operator Reward Ledger (Epic #477)
 *
 * Per-masternode reward accounting at epoch granularity. XDPoS epochs are
 * 900 blocks; at each epoch checkpoint block the chain distributes rewards,
 * observable via the `XDPoS_getRewardByHash` RPC on the checkpoint block
 * hash. Observed rewards are persisted to skynet.reward_ledger (migration
 * 117) so the ledger survives RPC outages and can power CSV / PDF / tax
 * exports.
 *
 * Extensions (migration 151):
 *  - Per-epoch attribution: each row also carries the uniform-share
 *    expectation (mean of the epoch's full reward map) in expected_wei.
 *  - Expected-vs-actual shortfall detection: epochs more than
 *    REWARD_SHORTFALL_THRESHOLD_PCT (default 25%) below expectation are
 *    recorded to skynet.reward_shortfalls and paged through the canonical
 *    alert engine as a node-health signal.
 *  - Fiat provenance: getXdcPriceQuote() reports where the XDC/USD rate
 *    came from (env pin vs CoinGecko) for audit-ready exports.
 *
 * Degradation contract (XDC_RPC_URL is known to break upstream):
 *  - Chain fetch failures throw — callers (API route) catch and serve the
 *    persisted ledger with `chainAvailable: false`.
 *  - DB failures (e.g. migration 117/151 not applied yet) return null so
 *    callers can answer with `persisted: false` instead of a 500.
 *  - USD valuation is optional: XDC_PRICE_USD env override wins, then the
 *    public CoinGecko price (short timeout, cached); when both are
 *    unavailable all `rewardUsd` fields are null and `usdAvailable` is
 *    false.
 */

import { queryAll } from './db';
import { logger } from './logger';
import { getRpcUrl } from './rpc';
import { buildTextPdf, paginateLines } from './pdf';

export const EPOCH_LENGTH = 900;

export type RewardSource = 'chain' | 'estimated';

export interface EpochReward {
  address: string; // 0x-prefixed lowercase
  epoch: number;
  checkpointBlock: number;
  rewardWei: string; // decimal wei string (no precision loss)
  source: RewardSource;
  /**
   * Expected reward for this epoch — the uniform-share expectation computed
   * as the truncated mean of ALL masternode rewards in the epoch's
   * XDPoS_getRewardByHash result (migration 151). null when unknown.
   */
  expectedRewardWei?: string | null;
  recordedAt?: string;
  /**
   * Statement annotations (#1163), set by lib/reward-statement.ts. Local
   * calendar day (YYYY-MM-DD in the requested tz) of the checkpoint block,
   * the XDC/USD price for that day, and its provenance
   * ('daily:<source>' | 'spot:<source>' | 'unavailable'). Absent on raw
   * ledger rows, in which case callers fall back to one spot price.
   */
  rewardDay?: string | null;
  priceUsd?: number | null;
  priceSource?: string | null;
}

export interface RewardShortfall {
  address: string; // 0x-prefixed lowercase
  epoch: number;
  checkpointBlock: number;
  expectedWei: string;
  actualWei: string;
  shortfallWei: string;
  /** 0-100, two decimals. */
  shortfallPct: number;
  detectedAt?: string;
  alertId?: number | null;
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

/**
 * USD value of one row: the row's own (reward-day) price when annotated
 * (#1163), else the fallback spot price.
 */
export function rowRewardUsd(
  row: Pick<EpochReward, 'rewardWei' | 'priceUsd'>,
  fallbackPriceUsd: number | null,
): string | null {
  return rewardWeiToUsd(row.rewardWei, row.priceUsd !== undefined ? row.priceUsd : fallbackPriceUsd);
}

/**
 * Compute aggregate totals over ledger rows (pure — unit-testable). When
 * rows carry their own `priceUsd` (#1163) the USD total is the sum of the
 * per-row values (each at its reward-day price), not total wei x one price.
 */
export function computeRewardTotals(
  rows: Pick<EpochReward, 'epoch' | 'rewardWei' | 'priceUsd'>[],
  priceUsd: number | null = null,
): RewardTotals {
  const totalWei = sumRewardWei(rows.map((r) => r.rewardWei));
  const epochs = rows.map((r) => r.epoch);
  let totalUsd: string | null;
  if (rows.some((r) => r.priceUsd !== undefined)) {
    let sum = 0;
    let any = false;
    for (const r of rows) {
      const usd = rowRewardUsd(r, priceUsd);
      if (usd != null) {
        sum += Number(BigInt(r.rewardWei)) / 1e18 * (r.priceUsd !== undefined ? r.priceUsd! : priceUsd!);
        any = true;
      }
    }
    totalUsd = any ? sum.toFixed(2) : null;
  } else {
    totalUsd = rewardWeiToUsd(totalWei, priceUsd);
  }
  return {
    totalRewardWei: totalWei,
    totalRewardXdc: weiToXdcString(totalWei),
    totalRewardUsd: totalUsd,
    epochCount: rows.length,
    firstEpoch: epochs.length ? Math.min(...epochs) : null,
    lastEpoch: epochs.length ? Math.max(...epochs) : null,
  };
}

// ---------------------------------------------------------------------------
// Expected-vs-actual shortfall detection (Epic #477)
// ---------------------------------------------------------------------------

/**
 * Shortfall threshold in percent: an epoch whose actual reward is more than
 * this many percent below the expected reward is flagged. Env override
 * REWARD_SHORTFALL_THRESHOLD_PCT; default 25 (%).
 */
export function getShortfallThresholdPct(): number {
  const raw = process.env.REWARD_SHORTFALL_THRESHOLD_PCT;
  if (raw != null && raw !== '') {
    const parsed = parseFloat(raw);
    if (Number.isFinite(parsed) && parsed > 0 && parsed <= 100) return parsed;
  }
  return 25;
}

/**
 * Parse ALL per-masternode rewards from an XDPoS_getRewardByHash result.
 * Tolerant of the same result shapes as parseEpochRewardForAddress.
 * Keys are normalized 0x-lowercase addresses; malformed entries are skipped.
 */
export function parseEpochRewardsMap(result: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (result == null || typeof result !== 'object') return out;
  const root = result as Record<string, unknown>;
  const rewards =
    root.rewards != null && typeof root.rewards === 'object'
      ? (root.rewards as Record<string, unknown>)
      : root;

  for (const [key, value] of Object.entries(rewards)) {
    const raw =
      value != null && typeof value === 'object'
        ? (value as Record<string, unknown>).reward
        : value;
    let wei: string | null = null;
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      wei = BigInt(Math.trunc(raw)).toString();
    } else if (typeof raw === 'string') {
      try {
        wei = BigInt(raw).toString(); // handles both 0x-hex and decimal
      } catch {
        wei = null;
      }
    }
    if (wei != null) out.set(normalizeAddress(key), wei);
  }
  return out;
}

/**
 * Expected reward for one masternode in an epoch: the truncated mean of all
 * masternode rewards in the epoch (uniform-share assumption — XDPoS splits
 * the epoch reward equally among sealing masternodes). Returns null when the
 * epoch reward map is empty.
 */
export function computeExpectedRewardWei(rewardMap: Map<string, string>): string | null {
  if (rewardMap.size === 0) return null;
  const total = sumRewardWei([...rewardMap.values()]);
  return (BigInt(total) / BigInt(rewardMap.size)).toString();
}

/**
 * Percentage by which the actual reward falls below the expectation
 * (2 decimals), regardless of any alert threshold — used for reporting
 * (CSV/PDF/JSON). Returns null when there is no expectation, the
 * expectation is zero, or the actual meets/exceeds it.
 */
export function computeShortfallPct(
  actualWei: string,
  expectedWei: string | null | undefined,
): number | null {
  if (expectedWei == null) return null;
  let actual: bigint;
  let expected: bigint;
  try {
    actual = BigInt(actualWei);
    expected = BigInt(expectedWei);
  } catch {
    return null;
  }
  if (expected <= 0n || actual >= expected) return null;
  return Number(((expected - actual) * 10_000n) / expected) / 100;
}

/**
 * Compare an epoch's actual reward against the expectation. Returns a
 * shortfall descriptor when the actual is more than `thresholdPct` below
 * the expected amount, else null. All wei math is bigint-exact; the
 * percentage is computed in basis points and returned with 2 decimals.
 * A null/zero expectation never flags (nothing to compare against).
 */
export function detectRewardShortfall(
  actualWei: string,
  expectedWei: string | null | undefined,
  thresholdPct: number = getShortfallThresholdPct(),
): { shortfallWei: string; shortfallPct: number } | null {
  if (expectedWei == null) return null;
  if (!Number.isFinite(thresholdPct) || thresholdPct <= 0 || thresholdPct > 100) return null;
  let actual: bigint;
  let expected: bigint;
  try {
    actual = BigInt(actualWei);
    expected = BigInt(expectedWei);
  } catch {
    return null;
  }
  if (expected <= 0n) return null;

  // Shortfall when actual < expected * (100 - threshold) / 100.
  // Compare in basis points to keep the threshold fractional-safe.
  const thresholdBp = BigInt(Math.round(thresholdPct * 100));
  if (actual * 10_000n >= expected * (10_000n - thresholdBp)) return null;

  const shortfall = expected - actual;
  const shortfallPct = Number((shortfall * 10_000n) / expected) / 100;
  return { shortfallWei: shortfall.toString(), shortfallPct };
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
  'expected_wei',
  'shortfall_pct',
  'source',
  'recorded_at',
  'reward_date',
  'price_usd',
  'price_source',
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
  const shortfallPct = computeShortfallPct(row.rewardWei, row.expectedRewardWei);
  return [
    row.address,
    String(row.epoch),
    String(row.checkpointBlock),
    row.rewardWei,
    weiToXdcString(row.rewardWei),
    rewardUsd ?? '',
    row.expectedRewardWei ?? '',
    shortfallPct != null ? shortfallPct.toFixed(2) : '',
    row.source,
    row.recordedAt ?? '',
    row.rewardDay ?? '',
    row.priceUsd != null ? String(row.priceUsd) : '',
    row.priceSource ?? '',
  ]
    .map(csvEscapeField)
    .join(',');
}

/** Build a full CSV document (header + rows + optional totals row). */
export function buildRewardsCsv(rows: EpochReward[], priceUsd: number | null = null): string {
  const lines: string[] = [REWARD_CSV_HEADERS.join(',')];
  for (const row of rows) {
    lines.push(rewardRowToCsvLine(row, rowRewardUsd(row, priceUsd)));
  }
  if (rows.length > 0) {
    const totals = computeRewardTotals(rows, priceUsd);
    lines.push(
      [
        'TOTAL',
        '',
        '',
        totals.totalRewardWei,
        totals.totalRewardXdc,
        totals.totalRewardUsd ?? '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
      ]
        .map(csvEscapeField)
        .join(','),
    );
  }
  return lines.join('\r\n') + '\r\n';
}

/**
 * Fleet-level consolidated CSV (Epic #477): every address's rows grouped
 * together, one SUBTOTAL row per address, and a grand TOTAL row at the end
 * — the accountant-ready fleet statement.
 */
export function buildFleetRewardsCsv(
  byAddress: Map<string, EpochReward[]>,
  priceUsd: number | null = null,
): string {
  const lines: string[] = [REWARD_CSV_HEADERS.join(',')];
  const allRows: EpochReward[] = [];

  for (const [address, rows] of [...byAddress.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    for (const row of rows) {
      lines.push(rewardRowToCsvLine(row, rowRewardUsd(row, priceUsd)));
      allRows.push(row);
    }
    if (rows.length > 0) {
      const subtotal = computeRewardTotals(rows, priceUsd);
      lines.push(
        [
          `SUBTOTAL ${address}`,
          `${subtotal.epochCount} epochs`,
          '',
          subtotal.totalRewardWei,
          subtotal.totalRewardXdc,
          subtotal.totalRewardUsd ?? '',
          '',
          '',
          '',
          subtotal.firstEpoch != null && subtotal.lastEpoch != null
            ? `epochs ${subtotal.firstEpoch}-${subtotal.lastEpoch}`
            : '',
          '',
          '',
          '',
        ]
          .map(csvEscapeField)
          .join(','),
      );
    }
  }

  if (allRows.length > 0) {
    const totals = computeRewardTotals(allRows, priceUsd);
    lines.push(
      [
        'TOTAL',
        `${totals.epochCount} epochs`,
        '',
        totals.totalRewardWei,
        totals.totalRewardXdc,
        totals.totalRewardUsd ?? '',
        '',
        '',
        '',
        '',
        '',
        '',
        '',
      ]
        .map(csvEscapeField)
        .join(','),
    );
  }
  return lines.join('\r\n') + '\r\n';
}

// ---------------------------------------------------------------------------
// PDF export (Epic #477) — monospaced ledger statement via lib/pdf.ts
// ---------------------------------------------------------------------------

const PDF_COL_SEP = '  ';

/** Fixed-width ledger row layout for the PDF (Courier keeps columns aligned). */
function rewardRowToPdfLine(row: EpochReward, rewardUsd: string | null): string {
  const shortfallPct = computeShortfallPct(row.rewardWei, row.expectedRewardWei);
  return [
    String(row.epoch).padEnd(8),
    String(row.checkpointBlock).padEnd(10),
    weiToXdcString(row.rewardWei).padStart(14),
    (rewardUsd ?? '-').padStart(10),
    (row.expectedRewardWei != null ? weiToXdcString(row.expectedRewardWei) : '-').padStart(14),
    (shortfallPct != null ? shortfallPct.toFixed(2) : '-').padStart(8),
    row.source.padEnd(9),
    (row.rewardDay ?? '-').padEnd(10),
    (row.priceUsd != null ? String(row.priceUsd) : '-').padStart(10),
    row.priceSource ?? '-',
  ].join(PDF_COL_SEP);
}

const PDF_TABLE_HEADER = [
  'epoch   ',
  'block     ',
  '   reward_xdc',
  '  usd',
  ' expected_xdc',
  'shrtfl%',
  'source   ',
  'day       ',
  '  price_usd',
  'price_source',
].join(PDF_COL_SEP);

export interface RewardsPdfMeta {
  /** e.g. "Masternode 0x1234…" or "Fleet: Acme Ops (3 nodes)". */
  subject: string;
  priceUsd: number | null;
  /** Fiat provenance: 'env' | 'coingecko' | null. */
  priceSource?: string | null;
  generatedAt?: string;
}

/** PDF ledger lines for one address group (header + rows + subtotal). */
function rewardsPdfSection(address: string, rows: EpochReward[], meta: RewardsPdfMeta): string[] {
  const lines: string[] = [
    address,
    PDF_TABLE_HEADER,
    '-'.repeat(PDF_TABLE_HEADER.length),
  ];
  for (const row of rows) {
    lines.push(rewardRowToPdfLine(row, rowRewardUsd(row, meta.priceUsd)));
  }
  if (rows.length > 0) {
    const totals = computeRewardTotals(rows, meta.priceUsd);
    lines.push('-'.repeat(PDF_TABLE_HEADER.length));
    lines.push(
      `TOTAL  ${totals.epochCount} epochs  ${totals.totalRewardXdc} XDC` +
        (totals.totalRewardUsd != null ? `  $${totals.totalRewardUsd}` : '') +
        (totals.firstEpoch != null && totals.lastEpoch != null
          ? `  (epochs ${totals.firstEpoch}-${totals.lastEpoch})`
          : ''),
    );
  }
  return lines;
}

/**
 * Build a PDF reward statement. `byAddress` holds one entry for a
 * single-node export, many for a fleet-consolidated export; each address
 * gets its own section, and multi-address exports get a grand total.
 */
export function buildRewardsPdf(byAddress: Map<string, EpochReward[]>, meta: RewardsPdfMeta): Buffer {
  const generatedAt = meta.generatedAt ?? new Date().toISOString();
  const lines: string[] = [
    'XDC SkyNet - Operator Reward Statement',
    meta.subject,
    `Generated: ${generatedAt}`,
    meta.priceUsd != null
      ? `XDC/USD: ${meta.priceUsd} (source: ${meta.priceSource ?? 'unknown'})`
      : 'XDC/USD: unavailable - USD values omitted',
    '',
  ];

  const allRows: EpochReward[] = [];
  for (const [address, rows] of [...byAddress.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    lines.push(...rewardsPdfSection(address, rows, meta), '');
    allRows.push(...rows);
  }

  if (byAddress.size > 1 && allRows.length > 0) {
    const totals = computeRewardTotals(allRows, meta.priceUsd);
    lines.push(
      `FLEET TOTAL  ${byAddress.size} nodes  ${totals.epochCount} epochs  ` +
        `${totals.totalRewardXdc} XDC` +
        (totals.totalRewardUsd != null ? `  $${totals.totalRewardUsd}` : ''),
    );
  }

  // 7pt Courier (~128 columns) fits the per-day price columns (#1163);
  // ~78 lines per US-Letter page at 9pt leading with 0.5in margins.
  return buildTextPdf(paginateLines(lines, 78), { fontSize: 7, leading: 9 });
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
 * Fetch the full per-masternode reward map for one epoch from chain data:
 * the checkpoint block hash, then XDPoS_getRewardByHash on it. Throws when
 * the RPC is unreachable — callers must degrade to the persisted ledger.
 */
export async function fetchEpochRewardMapFromChain(
  epoch: number,
  network?: string,
): Promise<{ checkpointBlock: number; rewards: Map<string, string> }> {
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
  return { checkpointBlock, rewards: parseEpochRewardsMap(rewardResult) };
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
  const target = normalizeAddress(address);
  const { checkpointBlock, rewards } = await fetchEpochRewardMapFromChain(epoch, network);

  return {
    address: target,
    epoch,
    checkpointBlock,
    rewardWei: rewards.get(target) ?? '0',
    expectedRewardWei: computeExpectedRewardWei(rewards),
    source: 'chain',
  };
}

export interface RewardChainSyncResult {
  address: string;
  currentEpoch: number;
  rewards: EpochReward[];
  /** Expected-vs-actual shortfalls detected during this sync (Epic #477). */
  shortfalls: RewardShortfall[];
  /** false when DB persistence was unavailable (e.g. migration 117 not applied) */
  persisted: boolean;
}

/**
 * Fire a reward_shortfall alert through the canonical alert engine —
 * best-effort, lazily imported so the ledger module keeps working (and
 * stays cheap to load) when the alert pipeline is unavailable.
 */
async function fireShortfallAlert(shortfall: RewardShortfall): Promise<number | null> {
  try {
    const { fireRewardShortfallAlert } = await import('./alert-engine');
    return await fireRewardShortfallAlert({
      address: shortfall.address,
      epoch: shortfall.epoch,
      checkpointBlock: shortfall.checkpointBlock,
      expectedWei: shortfall.expectedWei,
      actualWei: shortfall.actualWei,
      shortfallPct: shortfall.shortfallPct,
    });
  } catch (error) {
    logger.warn('[RewardLedger] shortfall alert delivery unavailable', {
      error: (error as Error).message,
    });
    return null;
  }
}

/**
 * Fetch rewards for the most recent `epochsBack` completed epochs and
 * persist them (idempotent via the (address, epoch) unique key). Each
 * epoch's full reward map also yields the uniform-share expectation, which
 * is persisted alongside the actual (migration 151) and drives
 * expected-vs-actual shortfall detection: shortfalls are recorded to
 * skynet.reward_shortfalls and paged through the alert engine as a
 * node-health signal. Throws when the RPC is unreachable; DB failures are
 * tolerated with `persisted: false`.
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
  const shortfalls: RewardShortfall[] = [];
  for (let epoch = fromEpoch; epoch <= currentEpoch; epoch++) {
    const { checkpointBlock, rewards: epochMap } = await fetchEpochRewardMapFromChain(
      epoch,
      network,
    );
    const actualWei = epochMap.get(target) ?? '0';
    const expectedWei = computeExpectedRewardWei(epochMap);
    rewards.push({
      address: target,
      epoch,
      checkpointBlock,
      rewardWei: actualWei,
      expectedRewardWei: expectedWei,
      source: 'chain',
    });

    const shortfall = detectRewardShortfall(actualWei, expectedWei);
    if (shortfall) {
      shortfalls.push({
        address: target,
        epoch,
        checkpointBlock,
        expectedWei: expectedWei as string,
        actualWei,
        shortfallWei: shortfall.shortfallWei,
        shortfallPct: shortfall.shortfallPct,
      });
    }
  }

  let persisted = true;
  try {
    await recordEpochRewards(rewards);
  } catch (error) {
    persisted = false;
    logger.warn('[RewardLedger] Persistence unavailable, serving chain-only data', {
      error: (error as Error).message,
    });
  }

  if (shortfalls.length > 0) {
    // Alert first (node-health signal), then persist the shortfall history
    // with the alert id when one was fired. Both are best-effort.
    for (const shortfall of shortfalls) {
      shortfall.alertId = await fireShortfallAlert(shortfall);
    }
    try {
      await recordRewardShortfalls(shortfalls);
    } catch (error) {
      logger.warn('[RewardLedger] Shortfall persistence unavailable', {
        error: (error as Error).message,
      });
    }
  }

  return { address: target, currentEpoch, rewards, shortfalls, persisted };
}

// ---------------------------------------------------------------------------
// Persistence (migration 117 + 151)
// ---------------------------------------------------------------------------

interface RewardLedgerRow {
  id: string;
  address: string;
  epoch: number;
  checkpoint_block: string;
  reward_wei: string;
  expected_wei: string | null;
  source: RewardSource;
  recorded_at: string;
}

function rowToEpochReward(r: RewardLedgerRow): EpochReward {
  return {
    address: r.address,
    epoch: r.epoch,
    checkpointBlock: Number(r.checkpoint_block),
    rewardWei: r.reward_wei,
    expectedRewardWei: r.expected_wei ?? null,
    source: r.source,
    recordedAt: r.recorded_at,
  };
}

function isUndefinedTableError(error: unknown): boolean {
  return (error as { code?: string })?.code === '42P01';
}

/** 42703 undefined_column — migration 151 (expected_wei) not applied yet. */
function isUndefinedColumnError(error: unknown): boolean {
  return (error as { code?: string })?.code === '42703';
}

/** Persistence-layer degradation: missing table OR missing column. */
function isPersistenceUnavailable(error: unknown): boolean {
  return isUndefinedTableError(error) || isUndefinedColumnError(error);
}

/**
 * Persist epoch rewards; idempotent via the (address, epoch) unique key.
 * expected_wei (migration 151) is written on first insert; re-syncs of an
 * already-recorded epoch keep the original row (chain checkpoint data is
 * immutable, so the expectation cannot change).
 */
export async function recordEpochRewards(rewards: EpochReward[]): Promise<number> {
  let inserted = 0;
  for (const reward of rewards) {
    const rows = await queryAll<{ id: string }>(
      `INSERT INTO skynet.reward_ledger
         (address, epoch, checkpoint_block, reward_wei, expected_wei, source)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT ON CONSTRAINT reward_ledger_unique DO NOTHING
       RETURNING id`,
      [
        normalizeAddress(reward.address),
        reward.epoch,
        reward.checkpointBlock,
        reward.rewardWei,
        reward.expectedRewardWei ?? null,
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
      `SELECT id, address, epoch, checkpoint_block, reward_wei::text, expected_wei::text,
              source, recorded_at,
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
    if (isPersistenceUnavailable(error)) return null;
    throw error;
  }
}

/**
 * Iterate ALL recorded rewards for an address in ascending-epoch order,
 * in pages, for streaming exports. `range` restricts the export to an
 * epoch window (Issue #738 — per-range statements). Yields [] when the
 * table is missing.
 */
export async function* iterateEpochRewards(
  address: string,
  pageSize = 500,
  range: { sinceEpoch?: number; untilEpoch?: number } = {},
): AsyncGenerator<EpochReward> {
  const where: string[] = ['address = $1'];
  const params: unknown[] = [normalizeAddress(address)];
  if (range.sinceEpoch != null) {
    params.push(range.sinceEpoch);
    where.push(`epoch >= $${params.length}`);
  }
  if (range.untilEpoch != null) {
    params.push(range.untilEpoch);
    where.push(`epoch <= $${params.length}`);
  }

  let offset = 0;
  for (;;) {
    let rows: RewardLedgerRow[];
    try {
      rows = await queryAll<RewardLedgerRow>(
        `SELECT id, address, epoch, checkpoint_block, reward_wei::text, expected_wei::text,
                source, recorded_at
         FROM skynet.reward_ledger
         WHERE ${where.join(' AND ')}
         ORDER BY epoch ASC, id ASC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, pageSize, offset],
      );
    } catch (error) {
      if (isPersistenceUnavailable(error)) return;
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
// Shortfall persistence (migration 151)
// ---------------------------------------------------------------------------

interface RewardShortfallRow {
  id: string;
  address: string;
  epoch: number;
  checkpoint_block: string;
  expected_wei: string;
  actual_wei: string;
  shortfall_pct: string;
  alert_id: string | null;
  detected_at: string;
}

function rowToRewardShortfall(r: RewardShortfallRow): RewardShortfall {
  const expected = BigInt(r.expected_wei);
  const actual = BigInt(r.actual_wei);
  return {
    address: r.address,
    epoch: r.epoch,
    checkpointBlock: Number(r.checkpoint_block),
    expectedWei: r.expected_wei,
    actualWei: r.actual_wei,
    shortfallWei: (expected - actual).toString(),
    shortfallPct: parseFloat(r.shortfall_pct),
    detectedAt: r.detected_at,
    alertId: r.alert_id != null ? Number(r.alert_id) : null,
  };
}

/**
 * Persist detected shortfalls; idempotent via the (address, epoch) unique
 * key — re-syncs of an already-flagged epoch are no-ops.
 */
export async function recordRewardShortfalls(shortfalls: RewardShortfall[]): Promise<number> {
  let inserted = 0;
  for (const s of shortfalls) {
    const rows = await queryAll<{ id: string }>(
      `INSERT INTO skynet.reward_shortfalls
         (address, epoch, checkpoint_block, expected_wei, actual_wei, shortfall_pct, alert_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT ON CONSTRAINT reward_shortfalls_unique DO NOTHING
       RETURNING id`,
      [
        normalizeAddress(s.address),
        s.epoch,
        s.checkpointBlock,
        s.expectedWei,
        s.actualWei,
        s.shortfallPct,
        s.alertId ?? null,
      ],
    );
    inserted += rows.length;
  }
  return inserted;
}

/**
 * Recorded shortfall history for an address, newest epoch first. Returns
 * null when migration 151 has not been applied yet.
 */
export async function listRewardShortfalls(
  address: string,
  limit = 50,
): Promise<RewardShortfall[] | null> {
  const capped = Math.min(Math.max(limit, 1), 500);
  try {
    const rows = await queryAll<RewardShortfallRow>(
      `SELECT id, address, epoch, checkpoint_block, expected_wei::text, actual_wei::text,
              shortfall_pct::text, alert_id, detected_at
       FROM skynet.reward_shortfalls
       WHERE address = $1
       ORDER BY epoch DESC
       LIMIT $2`,
      [normalizeAddress(address), capped],
    );
    return rows.map(rowToRewardShortfall);
  } catch (error) {
    if (isUndefinedTableError(error)) return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Optional USD price feed (degrades to null)
// ---------------------------------------------------------------------------

const PRICE_CACHE_TTL = 10 * 60 * 1000; // 10 minutes
let priceCache: { price: number; source: 'coingecko'; timestamp: number } | null = null;

export interface XdcPriceQuote {
  priceUsd: number | null;
  /** Fiat provenance for tax exports: env pin, CoinGecko, or null. */
  source: 'env' | 'coingecko' | null;
  /** ISO timestamp of when the quote was obtained (null when unavailable). */
  fetchedAt: string | null;
}

/**
 * Current XDC/USD price with provenance. Precedence: XDC_PRICE_USD env
 * override (operator pin for tax exports), then CoinGecko's public
 * simple/price endpoint with a 3s timeout and 10-minute cache. All fields
 * degrade to null when unavailable.
 */
export async function getXdcPriceQuote(): Promise<XdcPriceQuote> {
  const envPrice = process.env.XDC_PRICE_USD;
  if (envPrice) {
    const parsed = parseFloat(envPrice);
    if (Number.isFinite(parsed) && parsed > 0) {
      return { priceUsd: parsed, source: 'env', fetchedAt: new Date().toISOString() };
    }
  }

  if (priceCache && Date.now() - priceCache.timestamp < PRICE_CACHE_TTL) {
    return {
      priceUsd: priceCache.price,
      source: 'coingecko',
      fetchedAt: new Date(priceCache.timestamp).toISOString(),
    };
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    const response = await fetch(
      'https://api.coingecko.com/api/v3/simple/price?ids=xdc-network&vs_currencies=usd',
      { signal: controller.signal },
    );
    clearTimeout(timeout);
    if (!response.ok) return { priceUsd: null, source: null, fetchedAt: null };
    const data = (await response.json()) as { 'xdc-network'?: { usd?: number } };
    const price = data['xdc-network']?.usd;
    if (typeof price === 'number' && Number.isFinite(price) && price > 0) {
      priceCache = { price, source: 'coingecko', timestamp: Date.now() };
      return {
        priceUsd: price,
        source: 'coingecko',
        fetchedAt: new Date(priceCache.timestamp).toISOString(),
      };
    }
    return { priceUsd: null, source: null, fetchedAt: null };
  } catch {
    return { priceUsd: null, source: null, fetchedAt: null };
  }
}

/** Current XDC/USD price, or null when unavailable. See getXdcPriceQuote. */
export async function getXdcPriceUsd(): Promise<number | null> {
  return (await getXdcPriceQuote()).priceUsd;
}
