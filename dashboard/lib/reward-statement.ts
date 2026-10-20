/**
 * Reward statements by calendar date range, timezone and per-day price (#1163).
 *
 * - from/to (YYYY-MM-DD, inclusive) + IANA tz -> epoch range, via the block
 *   timestamps the chain indexer / ethstats feed already store.
 * - Each ledger row is stamped with its local reward day and the XDC/USD price
 *   of that day (skynet.xdc_price_daily). A day with no price row falls back
 *   to the spot quote and is marked `spot:<source>`; with no spot either the
 *   row is marked `unavailable` (price_usd null).
 * - aggregate=daily groups rows per address and day.
 *
 * Block timestamps outside the indexed range are estimated at 2s/block from
 * the nearest indexed block (XDC block time); `mapping: 'estimated'` flags it.
 */

import { query } from './db';
import { DEFAULT_CHAIN_ID } from './chains';
import {
  blockAnchors,
  blockTimes,
  dailyPrices,
  firstBlockAtOrAfter,
  type BlockAnchors,
  type DailyPrice,
} from './db/queries/reward-statement';
import {
  EPOCH_LENGTH,
  csvEscapeField,
  rewardWeiToUsd,
  sumRewardWei,
  weiToXdcString,
  type EpochReward,
  type XdcPriceQuote,
} from './reward-ledger';

export const BLOCK_TIME_MS = 2000;
const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const exec = (sql: string, params?: any[]) => query(sql, params) as Promise<any>;

// ---------------------------------------------------------------------------
// Dates and timezones (pure)
// ---------------------------------------------------------------------------

/** Valid IANA tz name or null. Empty/absent input means UTC. */
export function resolveTimezone(tz: string | null | undefined): string | null {
  if (tz == null || tz === '') return 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return null;
  }
}

/** Strict YYYY-MM-DD (real calendar date) or null. */
export function parseDateParam(value: string | null | undefined): string | null {
  if (!value || !DATE_RE.test(value)) return null;
  const d = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value ? null : value;
}

export function nextDay(date: string): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
}

/** Offset (ms) of `tz` from UTC at instant `utcMs`: local wall clock - UTC. */
function tzOffsetMs(utcMs: number, tz: string): number {
  const p = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const v = (t: string) => Number(p.find((x) => x.type === t)!.value);
  const local = Date.UTC(v('year'), v('month') - 1, v('day'), v('hour'), v('minute'), v('second'));
  return local - Math.floor(utcMs / 1000) * 1000;
}

/** UTC instant (ms) of 00:00 on `date` in `tz`; DST-safe (re-checks the offset). */
export function zonedMidnightUtc(date: string, tz: string): number {
  const guess = Date.parse(`${date}T00:00:00Z`);
  const first = guess - tzOffsetMs(guess, tz);
  return guess - tzOffsetMs(first, tz);
}

/** Local calendar day (YYYY-MM-DD) of an instant in `tz`. */
export function dayKey(utcMs: number, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(utcMs));
}

// ---------------------------------------------------------------------------
// Block clock: block number <-> time
// ---------------------------------------------------------------------------

export class StatementUnavailableError extends Error {}

function estimateTime(anchors: BlockAnchors, block: number): number {
  const a = block >= anchors.last.number ? anchors.last : anchors.first;
  return a.ts + (block - a.number) * BLOCK_TIME_MS;
}

function estimateBlock(anchors: BlockAnchors, ms: number): number {
  const a = ms >= anchors.last.ts ? anchors.last : anchors.first;
  return Math.max(0, a.number + Math.round((ms - a.ts) / BLOCK_TIME_MS));
}

/** First block at/after `ms`; `estimated` when outside the indexed range. */
async function blockAtTime(
  anchors: BlockAnchors,
  chainId: number,
  ms: number,
): Promise<{ block: number; estimated: boolean }> {
  if (ms >= anchors.first.ts && ms <= anchors.last.ts) {
    const n = await firstBlockAtOrAfter(exec, chainId, new Date(ms).toISOString());
    if (n != null) return { block: n, estimated: false };
  }
  return { block: estimateBlock(anchors, ms), estimated: true };
}

/**
 * Map an inclusive local date range to a ledger epoch range: the epochs whose
 * checkpoint block falls in [from 00:00, to+1 00:00) in `tz`. Either side may
 * be omitted (open-ended).
 */
export async function dateRangeToEpochs(
  range: { from?: string | null; to?: string | null; tz: string },
  chainId: number = DEFAULT_CHAIN_ID,
): Promise<{ sinceEpoch?: number; untilEpoch?: number; mapping: 'indexed' | 'estimated' }> {
  let anchors: BlockAnchors | null;
  try {
    anchors = await blockAnchors(exec, chainId);
  } catch {
    anchors = null;
  }
  if (!anchors) {
    throw new StatementUnavailableError('Block timestamps are unavailable - cannot map dates to epochs');
  }
  let estimated = false;
  const out: { sinceEpoch?: number; untilEpoch?: number } = {};
  if (range.from) {
    const r = await blockAtTime(anchors, chainId, zonedMidnightUtc(range.from, range.tz));
    estimated ||= r.estimated;
    out.sinceEpoch = Math.ceil(r.block / EPOCH_LENGTH);
  }
  if (range.to) {
    const r = await blockAtTime(anchors, chainId, zonedMidnightUtc(nextDay(range.to), range.tz));
    estimated ||= r.estimated;
    out.untilEpoch = Math.ceil(r.block / EPOCH_LENGTH) - 1;
  }
  return { ...out, mapping: estimated ? 'estimated' : 'indexed' };
}

// ---------------------------------------------------------------------------
// Per-row day + price (pure core + DB loader)
// ---------------------------------------------------------------------------

/** Stamp rows with rewardDay/priceUsd/priceSource. Pure: inputs are pre-loaded. */
export function applyDailyPrices(
  rows: EpochReward[],
  blockMs: Map<number, number>,
  prices: Map<string, DailyPrice>,
  tz: string,
  spot: Pick<XdcPriceQuote, 'priceUsd' | 'source'>,
): EpochReward[] {
  return rows.map((row) => {
    const ms = blockMs.get(row.checkpointBlock);
    const day = ms != null ? dayKey(ms, tz) : null;
    const daily = day ? prices.get(day) : undefined;
    if (daily) {
      return { ...row, rewardDay: day, priceUsd: daily.priceUsd, priceSource: `daily:${daily.source}` };
    }
    if (spot.priceUsd != null) {
      return { ...row, rewardDay: day, priceUsd: spot.priceUsd, priceSource: `spot:${spot.source ?? 'unknown'}` };
    }
    return { ...row, rewardDay: day, priceUsd: null, priceSource: 'unavailable' };
  });
}

/**
 * Annotate ledger rows with their reward day and per-day price. Never throws:
 * when block times or the price table are unavailable rows degrade to the
 * spot price (or `unavailable`).
 */
export async function annotateRewardRows(
  rows: EpochReward[],
  opts: { tz: string; quote: XdcPriceQuote; chainId?: number },
): Promise<EpochReward[]> {
  const chainId = opts.chainId ?? DEFAULT_CHAIN_ID;
  let blockMs = new Map<number, number>();
  let prices = new Map<string, DailyPrice>();
  if (rows.length > 0) {
    try {
      const blocks = [...new Set(rows.map((r) => r.checkpointBlock))];
      blockMs = await blockTimes(exec, chainId, blocks);
      const anchors = blocks.some((b) => !blockMs.has(b)) ? await blockAnchors(exec, chainId) : null;
      if (anchors) {
        for (const b of blocks) if (!blockMs.has(b)) blockMs.set(b, estimateTime(anchors, b));
      }
      const days = [...blockMs.values()].map((ms) => dayKey(ms, opts.tz)).sort();
      if (days.length > 0) prices = await dailyPrices(exec, days[0]!, days[days.length - 1]!);
    } catch {
      // degrade to spot / unavailable below
    }
  }
  return applyDailyPrices(rows, blockMs, prices, opts.tz, opts.quote);
}

// ---------------------------------------------------------------------------
// Daily aggregate
// ---------------------------------------------------------------------------

export interface DailyReward {
  address: string;
  day: string; // YYYY-MM-DD, or 'unknown' when the block time is unresolved
  epochCount: number;
  rewardWei: string;
  rewardXdc: string;
  priceUsd: number | null;
  priceSource: string | null;
  rewardUsd: string | null;
}

export function aggregateDaily(rows: EpochReward[]): DailyReward[] {
  const groups = new Map<string, EpochReward[]>();
  for (const r of rows) {
    const key = `${r.address}|${r.rewardDay ?? 'unknown'}`;
    const g = groups.get(key);
    if (g) g.push(r);
    else groups.set(key, [r]);
  }
  return [...groups.entries()]
    .map(([key, g]) => {
      const wei = sumRewardWei(g.map((r) => r.rewardWei));
      const priced = g.find((r) => r.priceUsd != null);
      const priceUsd = priced?.priceUsd ?? null;
      return {
        address: g[0]!.address,
        day: key.split('|')[1]!,
        epochCount: g.length,
        rewardWei: wei,
        rewardXdc: weiToXdcString(wei),
        priceUsd,
        priceSource: priced?.priceSource ?? g[0]!.priceSource ?? null,
        rewardUsd: rewardWeiToUsd(wei, priceUsd),
      };
    })
    .sort((a, b) => a.address.localeCompare(b.address) || a.day.localeCompare(b.day));
}

export const DAILY_CSV_HEADERS = [
  'address',
  'day',
  'epochs',
  'reward_wei',
  'reward_xdc',
  'price_usd',
  'reward_usd',
  'price_source',
] as const;

export function buildDailyRewardsCsv(daily: DailyReward[]): string {
  const lines: string[] = [DAILY_CSV_HEADERS.join(',')];
  for (const d of daily) {
    lines.push(
      [
        d.address,
        d.day,
        String(d.epochCount),
        d.rewardWei,
        d.rewardXdc,
        d.priceUsd != null ? String(d.priceUsd) : '',
        d.rewardUsd ?? '',
        d.priceSource ?? '',
      ]
        .map(csvEscapeField)
        .join(','),
    );
  }
  if (daily.length > 0) {
    const wei = sumRewardWei(daily.map((d) => d.rewardWei));
    const usd = daily.reduce((s, d) => s + (d.rewardUsd != null ? Number(d.rewardUsd) : 0), 0);
    lines.push(
      [
        'TOTAL',
        '',
        String(daily.reduce((s, d) => s + d.epochCount, 0)),
        wei,
        weiToXdcString(wei),
        '',
        daily.some((d) => d.rewardUsd != null) ? usd.toFixed(2) : '',
        '',
      ]
        .map(csvEscapeField)
        .join(','),
    );
  }
  return lines.join('\r\n') + '\r\n';
}
