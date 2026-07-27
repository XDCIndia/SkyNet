/**
 * Network fee/revenue economics + price overlay (issue #674).
 *
 * Pure, dependency-free computation layer for the network economics
 * dashboard — no DB, RPC or env imports so API routes
 * (/api/v1/economics, /api/cron/network-economics) and client components
 * (the /analytics health-chart USD price overlay) can all share it and the
 * math stays unit-testable without network access.
 *
 * Data flow:
 *   - /api/cron/network-economics ingests daily XDC/USD market snapshots
 *     from CoinGecko into skynet.xdc_price_daily (migration 200) and rolls
 *     indexed chain data (skynet.chain_blocks, skynet.node_metrics gas-price
 *     samples, skynet.reward_ledger epoch payouts) up into
 *     skynet.network_economics_daily via buildDailyEconomicsReport().
 *   - /api/v1/economics serves the daily series plus a per-epoch series
 *     built with buildEpochEconomicsReport().
 *   - /api/v1/economics/price serves the daily price series; the /analytics
 *     health charts align it onto their own time axis with
 *     alignPriceToSeries() when the USD price overlay toggle is on.
 *
 * Fee model: XDC has no reliably exposed EIP-1559 base fee, so fees are
 * estimated as gas_used × average sampled gas price (the same samples the
 * gas oracle uses). The burned fraction of fees is operator-configured
 * (XDC_FEE_BURN_FRACTION, default 0) because burn behavior is
 * network/version specific; rewards-vs-burned compares masternode reward
 * issuance against that burned share.
 */

/** XDPoS epoch length in blocks (matches lib/reward-ledger.ts). */
export const EPOCH_LENGTH = 900;

const WEI_DECIMALS = 18;
/** 1 gwei = 1e-9 XDC. */
export const GWEI_PER_XDC = 1e9;

// ─── Unit conversion ────────────────────────────────────────────────────────

/**
 * Convert a decimal wei string to whole-XDC float (8 decimal places) without
 * float precision loss on large values: wei sums routinely exceed 2^53, so
 * the conversion is done by decimal string slicing, not Number(wei) / 1e18.
 */
export function weiToXdc(wei: string): number {
  const negative = wei.startsWith('-');
  const digits = (negative ? wei.slice(1) : wei).replace(/^0+(?=\d)/, '');
  if (!/^\d+$/.test(digits)) return 0;
  const intPart = digits.length > WEI_DECIMALS ? digits.slice(0, -WEI_DECIMALS) : '0';
  const fracPart = digits.length > WEI_DECIMALS
    ? digits.slice(-WEI_DECIMALS)
    : digits.padStart(WEI_DECIMALS, '0');
  const value = Number(`${intPart}.${fracPart.slice(0, 8)}`);
  return negative ? -value : value;
}

/** Fees in XDC for a gas total at a gas price in gwei. */
export function feesXdcFromGas(gasUsed: number, gasPriceGwei: number): number {
  return (gasUsed * gasPriceGwei) / GWEI_PER_XDC;
}

/** Epoch index for a block number (XDPoS checkpoint every EPOCH_LENGTH blocks). */
export function epochForBlock(blockNumber: number): number {
  return Math.floor(blockNumber / EPOCH_LENGTH);
}

function round8(n: number): number {
  return Math.round(n * 1e8) / 1e8;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// ─── Daily economics ────────────────────────────────────────────────────────

/** Per-day indexed chain activity (rolled up from skynet.chain_blocks). */
export interface DailyChainRow {
  /** YYYY-MM-DD (UTC). */
  day: string;
  blockCount: number;
  txCount: number;
  /** Total gas units used over the day. */
  gasUsed: number;
  firstBlock: number | null;
  lastBlock: number | null;
}

export interface EconomicsDay {
  day: string;
  epochStart: number | null;
  epochEnd: number | null;
  blockCount: number;
  txCount: number;
  gasUsed: number;
  /** Mean sampled gas price for the day, null when no samples exist. */
  avgGasPriceGwei: number | null;
  /** Estimated fees (gas_used × avg gas price); null without a gas price. */
  feesXdc: number | null;
  feesUsd: number | null;
  /** Masternode rewards attributed to the day via epoch checkpoint blocks. */
  rewardsXdc: number;
  rewardsUsd: number | null;
  /** Burned share of fees (fees × burnFraction). */
  burnedXdc: number;
  burnedUsd: number | null;
  /** Rewards issued minus fees burned (deflationary pressure gauge). */
  netIssuanceXdc: number;
  priceUsd: number | null;
}

/**
 * Merge per-day chain activity, epoch-reward attribution, gas-price samples
 * and market price into the daily economics series. Days present in `days`
 * or `rewardsByDay` produce a row (union, ascending); price-only days do
 * not — economics rows require observed chain activity.
 *
 * `burnFraction` (0..1) is the operator-configured share of fees treated as
 * burned; values outside [0, 1] are clamped.
 */
export function buildDailyEconomicsReport(input: {
  days: DailyChainRow[];
  rewardsByDay: { day: string; rewardWei: string }[];
  avgGasPriceByDay: { day: string; avgGasPriceGwei: number }[];
  priceByDay: { day: string; priceUsd: number }[];
  burnFraction: number;
}): EconomicsDay[] {
  const burnFraction = Math.min(1, Math.max(0, input.burnFraction));
  const rewards = new Map(input.rewardsByDay.map((r) => [r.day, r.rewardWei]));
  const gasPrice = new Map(input.avgGasPriceByDay.map((r) => [r.day, r.avgGasPriceGwei]));
  const price = new Map(input.priceByDay.map((r) => [r.day, r.priceUsd]));

  const allDays = new Set<string>([
    ...input.days.map((d) => d.day),
    ...input.rewardsByDay.map((r) => r.day),
  ]);

  const chainByDay = new Map(input.days.map((d) => [d.day, d]));

  return Array.from(allDays)
    .sort()
    .map((day) => {
      const chain = chainByDay.get(day);
      const avgGasPriceRaw = gasPrice.get(day);
      const avgGasPriceGwei =
        avgGasPriceRaw != null && Number.isFinite(avgGasPriceRaw) && avgGasPriceRaw > 0
          ? avgGasPriceRaw
          : null;
      const priceUsdRaw = price.get(day);
      const priceUsd =
        priceUsdRaw != null && Number.isFinite(priceUsdRaw) && priceUsdRaw > 0
          ? priceUsdRaw
          : null;

      const gasUsed = chain?.gasUsed ?? 0;
      const feesXdc =
        avgGasPriceGwei != null && gasUsed > 0
          ? round8(feesXdcFromGas(gasUsed, avgGasPriceGwei))
          : null;
      const rewardsXdc = round8(weiToXdc(rewards.get(day) ?? '0'));
      const burnedXdc = round8((feesXdc ?? 0) * burnFraction);

      const usd = (xdc: number | null): number | null =>
        xdc != null && priceUsd != null ? round2(xdc * priceUsd) : null;

      return {
        day,
        epochStart: chain?.firstBlock != null ? epochForBlock(chain.firstBlock) : null,
        epochEnd: chain?.lastBlock != null ? epochForBlock(chain.lastBlock) : null,
        blockCount: chain?.blockCount ?? 0,
        txCount: chain?.txCount ?? 0,
        gasUsed,
        avgGasPriceGwei,
        feesXdc,
        feesUsd: usd(feesXdc),
        rewardsXdc,
        rewardsUsd: usd(rewardsXdc),
        burnedXdc,
        burnedUsd: usd(burnedXdc),
        netIssuanceXdc: round8(rewardsXdc - burnedXdc),
        priceUsd,
      };
    });
}

/** Dashboard totals over a daily series. */
export interface EconomicsSummary {
  days: number;
  totalFeesXdc: number;
  totalFeesUsd: number | null;
  totalRewardsXdc: number;
  totalRewardsUsd: number | null;
  totalBurnedXdc: number;
  totalBurnedUsd: number | null;
  netIssuanceXdc: number;
  avgDailyFeesXdc: number | null;
  latestPriceUsd: number | null;
}

/** Aggregate a daily series into dashboard summary cards. */
export function summarizeEconomics(days: EconomicsDay[]): EconomicsSummary {
  const feeDays = days.filter((d) => d.feesXdc != null);
  const sum = (pick: (d: EconomicsDay) => number | null): number =>
    days.reduce((acc, d) => acc + (pick(d) ?? 0), 0);
  const nullableSum = (pick: (d: EconomicsDay) => number | null): number | null =>
    days.some((d) => pick(d) != null) ? round2(sum(pick)) : null;

  const latestPriced = [...days].reverse().find((d) => d.priceUsd != null);

  return {
    days: days.length,
    totalFeesXdc: round8(sum((d) => d.feesXdc)),
    totalFeesUsd: nullableSum((d) => d.feesUsd),
    totalRewardsXdc: round8(sum((d) => d.rewardsXdc)),
    totalRewardsUsd: nullableSum((d) => d.rewardsUsd),
    totalBurnedXdc: round8(sum((d) => d.burnedXdc)),
    totalBurnedUsd: nullableSum((d) => d.burnedUsd),
    netIssuanceXdc: round8(sum((d) => d.netIssuanceXdc)),
    avgDailyFeesXdc:
      feeDays.length > 0 ? round8(sum((d) => d.feesXdc) / feeDays.length) : null,
    latestPriceUsd: latestPriced?.priceUsd ?? null,
  };
}

// ─── Per-epoch economics ────────────────────────────────────────────────────

export interface EpochEconomics {
  epoch: number;
  checkpointBlock: number;
  blockCount: number;
  txCount: number;
  gasUsed: number;
  feesXdc: number | null;
  rewardsXdc: number;
  burnedXdc: number;
}

/**
 * Per-epoch fee/reward series. `blocks` are indexed blocks (any order);
 * `avgGasPriceGwei` is the mean sampled gas price over the whole window
 * (epoch-granularity samples are too sparse to be meaningful per epoch).
 */
export function buildEpochEconomicsReport(input: {
  blocks: { blockNumber: number; gasUsed: number; txCount: number }[];
  rewardsByEpoch: { epoch: number; rewardWei: string }[];
  avgGasPriceGwei: number | null;
  burnFraction: number;
}): EpochEconomics[] {
  const burnFraction = Math.min(1, Math.max(0, input.burnFraction));
  const rewards = new Map(input.rewardsByEpoch.map((r) => [r.epoch, r.rewardWei]));

  const byEpoch = new Map<number, { blockCount: number; txCount: number; gasUsed: number }>();
  for (const block of input.blocks) {
    if (!Number.isFinite(block.blockNumber) || block.blockNumber < 0) continue;
    const epoch = epochForBlock(block.blockNumber);
    let entry = byEpoch.get(epoch);
    if (!entry) {
      entry = { blockCount: 0, txCount: 0, gasUsed: 0 };
      byEpoch.set(epoch, entry);
    }
    entry.blockCount += 1;
    entry.txCount += block.txCount;
    entry.gasUsed += block.gasUsed;
  }
  for (const { epoch } of input.rewardsByEpoch) {
    if (!byEpoch.has(epoch)) byEpoch.set(epoch, { blockCount: 0, txCount: 0, gasUsed: 0 });
  }

  const gasPrice =
    input.avgGasPriceGwei != null &&
    Number.isFinite(input.avgGasPriceGwei) &&
    input.avgGasPriceGwei > 0
      ? input.avgGasPriceGwei
      : null;

  return Array.from(byEpoch.entries())
    .sort(([a], [b]) => a - b)
    .map(([epoch, entry]) => {
      const feesXdc =
        gasPrice != null && entry.gasUsed > 0
          ? round8(feesXdcFromGas(entry.gasUsed, gasPrice))
          : null;
      const rewardsXdc = round8(weiToXdc(rewards.get(epoch) ?? '0'));
      return {
        epoch,
        checkpointBlock: epoch * EPOCH_LENGTH,
        blockCount: entry.blockCount,
        txCount: entry.txCount,
        gasUsed: entry.gasUsed,
        feesXdc,
        rewardsXdc,
        burnedXdc: round8((feesXdc ?? 0) * burnFraction),
      };
    });
}

// ─── USD price overlay ──────────────────────────────────────────────────────

export interface PricePoint {
  /** Milliseconds since epoch. */
  time: number;
  priceUsd: number;
}

/**
 * Align a (usually daily) price series onto an arbitrary health-chart time
 * axis so market events can be visually correlated with congestion/stall
 * incidents: each target timestamp gets the price of the latest price point
 * at or before it (step interpolation), or null when it predates every
 * price point. Duplicate/out-of-order price points are tolerated.
 */
export function alignPriceToSeries(
  targetTimesMs: number[],
  pricePoints: PricePoint[]
): (number | null)[] {
  const sorted = pricePoints
    .filter((p) => Number.isFinite(p.time) && Number.isFinite(p.priceUsd) && p.priceUsd > 0)
    .sort((a, b) => a.time - b.time);

  return targetTimesMs.map((t) => {
    if (!Number.isFinite(t) || sorted.length === 0 || t < sorted[0]!.time) return null;
    // Binary search for the last price point at or before t.
    let lo = 0;
    let hi = sorted.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (sorted[mid]!.time <= t) lo = mid;
      else hi = mid - 1;
    }
    return sorted[lo]!.priceUsd;
  });
}

// ─── CoinGecko market feed ──────────────────────────────────────────────────

const COINGECKO_API_BASE = 'https://api.coingecko.com/api/v3';
const COINGECKO_COIN_ID = 'xdc-network';

export interface MarketChartPoint {
  /** Milliseconds since epoch. */
  time: number;
  priceUsd: number;
  marketCapUsd: number | null;
  volumeUsd: number | null;
}

export interface CoinGeckoClientOptions {
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

/**
 * Parse a CoinGecko /coins/{id}/market_chart payload. Pure — unit-tested
 * without network access. Entries with a non-positive or non-finite price
 * are dropped; market cap / volume are optional and null when absent.
 */
export function parseMarketChart(payload: unknown): MarketChartPoint[] {
  if (payload == null || typeof payload !== 'object') {
    throw new Error('CoinGecko market_chart returned an unexpected payload');
  }
  const { prices, market_caps: marketCaps, total_volumes: volumes } = payload as {
    prices?: unknown;
    market_caps?: unknown;
    total_volumes?: unknown;
  };
  if (!Array.isArray(prices)) {
    throw new Error('CoinGecko market_chart returned an unexpected payload');
  }

  const points: MarketChartPoint[] = [];
  for (let i = 0; i < prices.length; i++) {
    const entry = prices[i];
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [time, priceUsd] = entry as [number, number];
    if (!Number.isFinite(time) || !Number.isFinite(priceUsd) || priceUsd <= 0) continue;

    const cap = Array.isArray(marketCaps) ? (marketCaps[i] as [number, number] | undefined) : undefined;
    const vol = Array.isArray(volumes) ? (volumes[i] as [number, number] | undefined) : undefined;

    points.push({
      time,
      priceUsd,
      marketCapUsd: cap && Number.isFinite(cap[1]) ? cap[1] : null,
      volumeUsd: vol && Number.isFinite(vol[1]) ? vol[1] : null,
    });
  }
  return points.sort((a, b) => a.time - b.time);
}

/**
 * Fetch the XDC/USD market chart (daily granularity for day ranges > 90
 * is CoinGecko's own bucketing; short ranges return finer points which the
 * caller rolls up by day).
 */
export async function fetchXdcMarketChart(
  days: number,
  options: CoinGeckoClientOptions = {}
): Promise<MarketChartPoint[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const url =
    `${COINGECKO_API_BASE}/coins/${COINGECKO_COIN_ID}/market_chart` +
    `?vs_currency=usd&days=${Math.max(1, Math.floor(days))}`;
  const res = await fetchImpl(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'skynet-network-economics' },
  });
  if (!res.ok) {
    throw new Error(`CoinGecko market_chart failed: ${res.status} ${res.statusText}`);
  }
  return parseMarketChart(await res.json());
}
