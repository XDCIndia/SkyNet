/**
 * Oracle / Price-Feed Deviation Monitor — Issue #753
 *
 * Watches a configurable set of XDC-ecosystem assets and polls 2+ price
 * sources per asset (CEX aggregators, DEX feeds, on-chain oracles — any HTTP
 * JSON endpoint with a numeric price field). Each cycle it records every
 * source's price in skynet.price_feed_sources (latest state) and appends a
 * per-asset deviation sample to skynet.price_deviation_history (migration
 * 161). The cross-source reference price is the median of the healthy
 * sources; when the worst source deviates past the warn/critical thresholds
 * a deduped alert fires (manipulation-scale divergence) and auto-resolves on
 * recovery. Assets with a configured USD peg (stablecoins) additionally get
 * depeg detection against the peg target. The /api/v1/oracles endpoint
 * renders the stored state.
 *
 * Configuration (all optional, env-overridable):
 *   PRICE_WATCH_ASSETS              JSON array overriding the default watch
 *                                   list (see DEFAULT_WATCHED_ASSETS shape)
 *   PRICE_WATCH_INTERVAL_MS         poll interval, default 300000 (5 min)
 *   PRICE_DEVIATION_WARN_PCT        cross-source deviation warn, default 2 (%)
 *   PRICE_DEVIATION_CRITICAL_PCT    cross-source deviation critical, default 5 (%)
 *
 * All database writes are fire-and-forget tolerant: the tables may not exist
 * yet on older databases, and monitoring must never take the job down.
 */

import { query, queryAll } from '@/lib/db';
import { logger } from '@/lib/logger';
import { scheduleJob } from '@/lib/job-monitor';

export const DEFAULT_POLL_INTERVAL_MS = 5 * 60_000;
export const DEFAULT_DEVIATION_WARN_PCT = 2;
export const DEFAULT_DEVIATION_CRITICAL_PCT = 5;
export const DEFAULT_DEPEG_WARN_PCT = 1;
export const DEFAULT_DEPEG_CRITICAL_PCT = 3;
export const PROBE_TIMEOUT_MS = 10_000;
/** History retention for the deviation-over-time chart; pruned once per cycle. */
export const HISTORY_RETENTION_DAYS = 7;

export type PriceSourceKind = 'cex' | 'dex' | 'oracle';

export interface PriceSourceConfig {
  name: string;
  kind: PriceSourceKind;
  url: string;
  /** Dot-separated JSON path to the numeric price field, e.g. "quotes.USD.price". */
  path: string;
}

export interface WatchedAssetConfig {
  symbol: string;
  /** USD peg target for stablecoins; null for free-floating assets. */
  pegUsd: number | null;
  depegWarnPct: number;
  depegCriticalPct: number;
  sources: PriceSourceConfig[];
}

export type AssetPriceStatus =
  | 'ok'
  | 'diverged'
  | 'severely_diverged'
  | 'depegged'
  | 'severely_depegged'
  | 'insufficient_sources';

// ─────────────────────────────────────────────────────────────
// Configuration
// ─────────────────────────────────────────────────────────────

/**
 * Default watch list: XDC (free-floating, cross-source deviation only) and
 * USDT (peg $1.00, deviation + depeg detection), each priced by two public
 * CEX aggregators. Operators add DEX TWAP / on-chain oracle feeds by
 * overriding PRICE_WATCH_ASSETS with the same shape.
 */
export const DEFAULT_WATCHED_ASSETS: WatchedAssetConfig[] = [
  {
    symbol: 'XDC',
    pegUsd: null,
    depegWarnPct: DEFAULT_DEPEG_WARN_PCT,
    depegCriticalPct: DEFAULT_DEPEG_CRITICAL_PCT,
    sources: [
      {
        name: 'coingecko',
        kind: 'cex',
        url: 'https://api.coingecko.com/api/v3/simple/price?ids=xdce-crowd-sale&vs_currencies=usd',
        path: 'xdce-crowd-sale.usd',
      },
      {
        name: 'coinpaprika',
        kind: 'cex',
        url: 'https://api.coinpaprika.com/v1/tickers/xdc-xdc-network?quotes=USD',
        path: 'quotes.USD.price',
      },
    ],
  },
  {
    symbol: 'USDT',
    pegUsd: 1.0,
    depegWarnPct: DEFAULT_DEPEG_WARN_PCT,
    depegCriticalPct: DEFAULT_DEPEG_CRITICAL_PCT,
    sources: [
      {
        name: 'coingecko',
        kind: 'cex',
        url: 'https://api.coingecko.com/api/v3/simple/price?ids=tether&vs_currencies=usd',
        path: 'tether.usd',
      },
      {
        name: 'coinpaprika',
        kind: 'cex',
        url: 'https://api.coinpaprika.com/v1/tickers/usdt-tether?quotes=USD',
        path: 'quotes.USD.price',
      },
    ],
  },
];

function isValidAssetConfig(asset: unknown): asset is WatchedAssetConfig {
  if (typeof asset !== 'object' || asset === null) return false;
  const a = asset as Record<string, unknown>;
  if (typeof a.symbol !== 'string' || a.symbol.length === 0) return false;
  if (!Array.isArray(a.sources) || a.sources.length === 0) return false;
  return a.sources.every(
    (s) =>
      typeof s === 'object' &&
      s !== null &&
      typeof (s as Record<string, unknown>).name === 'string' &&
      typeof (s as Record<string, unknown>).url === 'string' &&
      typeof (s as Record<string, unknown>).path === 'string'
  );
}

/** Watched assets, overridable as a JSON array via PRICE_WATCH_ASSETS. */
export function getWatchedAssets(env: Record<string, string | undefined> = process.env): WatchedAssetConfig[] {
  const raw = env.PRICE_WATCH_ASSETS;
  if (!raw) return DEFAULT_WATCHED_ASSETS;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0 && parsed.every(isValidAssetConfig)) {
      return parsed.map((asset) => ({
        ...asset,
        pegUsd: asset.pegUsd ?? null,
        depegWarnPct: asset.depegWarnPct ?? DEFAULT_DEPEG_WARN_PCT,
        depegCriticalPct: asset.depegCriticalPct ?? DEFAULT_DEPEG_CRITICAL_PCT,
        sources: asset.sources.map((s) => ({ ...s, kind: s.kind ?? 'cex' })),
      }));
    }
    logger.error('[OracleDeviation] PRICE_WATCH_ASSETS is not a valid asset array, using defaults');
  } catch (err: any) {
    logger.error('[OracleDeviation] Failed to parse PRICE_WATCH_ASSETS, using defaults', {
      message: err?.message ?? String(err),
    });
  }
  return DEFAULT_WATCHED_ASSETS;
}

function parsePositiveNumber(value: string | undefined, fallback: number): number {
  const parsed = parseFloat(value ?? '');
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export interface DeviationThresholds {
  warnPct: number;
  criticalPct: number;
}

export function getDeviationThresholds(env: Record<string, string | undefined> = process.env): DeviationThresholds {
  return {
    warnPct: parsePositiveNumber(env.PRICE_DEVIATION_WARN_PCT, DEFAULT_DEVIATION_WARN_PCT),
    criticalPct: parsePositiveNumber(env.PRICE_DEVIATION_CRITICAL_PCT, DEFAULT_DEVIATION_CRITICAL_PCT),
  };
}

// ─────────────────────────────────────────────────────────────
// Pure parsing / assessment logic (unit tested without network/DB)
// ─────────────────────────────────────────────────────────────

/**
 * Walk a dot-separated JSON path and return the numeric price at the end.
 * Accepts numbers and numeric strings; rejects anything non-finite or
 * non-positive (a price of 0 or NaN is a broken feed, not a data point).
 */
export function extractPrice(body: unknown, path: string): number | null {
  let node: unknown = body;
  for (const key of path.split('.')) {
    if (typeof node !== 'object' || node === null) return null;
    node = (node as Record<string, unknown>)[key];
  }
  const price = typeof node === 'number' ? node : typeof node === 'string' ? parseFloat(node) : NaN;
  return Number.isFinite(price) && price > 0 ? price : null;
}

/** Median of a non-empty array; the reference price for deviation math. */
export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export interface SourcePriceSample {
  source: string;
  price: number;
}

export interface DeviationResult {
  referencePrice: number;
  /** Worst absolute deviation from the median reference, in percent. */
  maxDeviationPct: number;
  perSource: { source: string; price: number; deviationPct: number }[];
}

/**
 * Compute per-source deviation against the median reference price. Requires
 * at least 2 samples — with a single source there is nothing to compare.
 */
export function computeDeviation(samples: readonly SourcePriceSample[]): DeviationResult | null {
  if (samples.length < 2) return null;
  const referencePrice = median(samples.map((s) => s.price));
  const perSource = samples.map((s) => ({
    source: s.source,
    price: s.price,
    deviationPct: (Math.abs(s.price - referencePrice) / referencePrice) * 100,
  }));
  return {
    referencePrice,
    maxDeviationPct: Math.max(...perSource.map((s) => s.deviationPct)),
    perSource,
  };
}

export interface AssetAssessment {
  status: AssetPriceStatus;
  referencePrice: number | null;
  maxDeviationPct: number | null;
  /** Distance of the reference price from the peg, percent; null without a peg. */
  depegPct: number | null;
}

/**
 * Classify one asset's samples. Deviation from the cross-source median is
 * checked first (a manipulated source dragging the median still leaves the
 * remaining honest sources diverged); the peg check follows for stablecoins
 * and escalates the verdict when the whole market has moved off the peg.
 */
export function assessAsset(args: {
  samples: readonly SourcePriceSample[];
  pegUsd: number | null;
  warnPct: number;
  criticalPct: number;
  depegWarnPct: number;
  depegCriticalPct: number;
}): AssetAssessment {
  const { samples, pegUsd, warnPct, criticalPct, depegWarnPct, depegCriticalPct } = args;

  const deviation = computeDeviation(samples);
  if (deviation === null) {
    return { status: 'insufficient_sources', referencePrice: null, maxDeviationPct: null, depegPct: null };
  }

  let status: AssetPriceStatus = 'ok';
  if (deviation.maxDeviationPct >= criticalPct) status = 'severely_diverged';
  else if (deviation.maxDeviationPct >= warnPct) status = 'diverged';

  let depegPct: number | null = null;
  if (pegUsd !== null && pegUsd > 0) {
    depegPct = (Math.abs(deviation.referencePrice - pegUsd) / pegUsd) * 100;
    if (depegPct >= depegCriticalPct) status = 'severely_depegged';
    else if (depegPct >= depegWarnPct && status === 'ok') status = 'depegged';
  }

  return {
    status,
    referencePrice: deviation.referencePrice,
    maxDeviationPct: deviation.maxDeviationPct,
    depegPct,
  };
}

// ─────────────────────────────────────────────────────────────
// Probing
// ─────────────────────────────────────────────────────────────

export interface SourceProbeResult {
  reachable: boolean;
  price: number | null;
  latencyMs: number | null;
  error: string | null;
}

/** Fetch one price source and extract the configured field. Never throws. */
export async function probeSource(
  source: PriceSourceConfig,
  timeoutMs: number = PROBE_TIMEOUT_MS
): Promise<SourceProbeResult> {
  const startedAt = Date.now();
  try {
    const res = await fetch(source.url, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: 'application/json' },
    });
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      return { reachable: false, price: null, latencyMs, error: `HTTP ${res.status}` };
    }
    const body: unknown = await res.json().catch(() => null);
    const price = extractPrice(body, source.path);
    if (price === null) {
      return { reachable: false, price: null, latencyMs, error: 'Malformed price response' };
    }
    return { reachable: true, price, latencyMs, error: null };
  } catch (err: any) {
    return {
      reachable: false,
      price: null,
      latencyMs: Date.now() - startedAt,
      error: err?.message ?? String(err),
    };
  }
}

// ─────────────────────────────────────────────────────────────
// Persistence + alerting
// ─────────────────────────────────────────────────────────────

export interface PriceSourceRow {
  asset: string;
  source: string;
  kind: string;
  price: string | number | null;
  reachable: boolean | null;
  latency_ms: number | null;
  fetched_at: string | null;
  last_error: string | null;
}

export interface DeviationHistoryRow {
  asset: string;
  reference_price: string | number | null;
  max_deviation_pct: string | number | null;
  depeg_pct: string | number | null;
  status: AssetPriceStatus;
  checked_at: string;
}

function alertFingerprint(kind: 'deviation' | 'depeg' | 'source', asset: string, source?: string): string {
  return source ? `oracle-${kind}-${asset}-${source}` : `oracle-${kind}-${asset}`;
}

async function raiseAlert(severity: 'warning' | 'critical', title: string, message: string, fingerprint: string): Promise<void> {
  await query(
    `INSERT INTO skynet.alerts
       (severity, title, message, status, fingerprint, triggered_at)
     VALUES ($1, $2, $3, 'active', $4, NOW())
     ON CONFLICT (fingerprint) DO UPDATE SET triggered_at = NOW(), status = 'active', message = EXCLUDED.message`,
    [severity, title, message, fingerprint]
  ).catch(() => {}); // alerts table may not exist yet
}

async function resolveAlert(fingerprint: string): Promise<void> {
  await query(
    `UPDATE skynet.alerts
        SET status = 'resolved', resolved_at = NOW()
      WHERE fingerprint = $1 AND status = 'active'`,
    [fingerprint]
  ).catch(() => {});
}

function formatPct(value: number): string {
  return `${value.toFixed(2)}%`;
}

async function applyAlerts(
  asset: WatchedAssetConfig,
  probes: Map<string, SourceProbeResult>,
  assessment: AssetAssessment,
  thresholds: DeviationThresholds
): Promise<void> {
  // Per-source failures — a single broken feed is a warning and removes one
  // comparison leg, so operators should know.
  for (const source of asset.sources) {
    const probe = probes.get(source.name);
    const fp = alertFingerprint('source', asset.symbol, source.name);
    if (probe && !probe.reachable) {
      await raiseAlert(
        'warning',
        `Price feed unreachable: ${asset.symbol}/${source.name}`,
        `The ${source.name} price feed for ${asset.symbol} (${source.url}) failed: ` +
          `${probe.error ?? 'unknown error'}. The ${asset.symbol} deviation check is running on fewer sources.`,
        fp
      );
    } else {
      await resolveAlert(fp);
    }
  }

  // Cross-source deviation — manipulation-scale divergence between feeds.
  const deviationFp = alertFingerprint('deviation', asset.symbol);
  if (assessment.status === 'diverged' || assessment.status === 'severely_diverged') {
    const critical = assessment.status === 'severely_diverged';
    await raiseAlert(
      critical ? 'critical' : 'warning',
      `${critical ? 'Severe price divergence' : 'Price divergence'}: ${asset.symbol}`,
      `${asset.symbol} price sources disagree by ${formatPct(assessment.maxDeviationPct ?? 0)} around the ` +
        `median reference $${assessment.referencePrice?.toFixed(6)} ` +
        `(warn at ${formatPct(thresholds.warnPct)}, critical at ${formatPct(thresholds.criticalPct)}). ` +
        `A feed may be stale, manipulated, or tracking a different market.`,
      deviationFp
    );
  } else {
    await resolveAlert(deviationFp);
  }

  // Depeg — the whole market has moved off the configured peg target.
  const depegFp = alertFingerprint('depeg', asset.symbol);
  if (assessment.status === 'depegged' || assessment.status === 'severely_depegged') {
    const critical = assessment.status === 'severely_depegged';
    await raiseAlert(
      critical ? 'critical' : 'warning',
      `${critical ? 'Severe depeg' : 'Depeg'}: ${asset.symbol}`,
      `${asset.symbol} trades at $${assessment.referencePrice?.toFixed(6)}, ` +
        `${formatPct(assessment.depegPct ?? 0)} away from its $${asset.pegUsd} peg ` +
        `(warn at ${formatPct(asset.depegWarnPct)}, critical at ${formatPct(asset.depegCriticalPct)}).`,
      depegFp
    );
  } else {
    await resolveAlert(depegFp);
  }
}

async function recordCheck(
  asset: WatchedAssetConfig,
  probes: Map<string, SourceProbeResult>,
  assessment: AssetAssessment
): Promise<void> {
  try {
    for (const source of asset.sources) {
      const probe = probes.get(source.name);
      if (!probe) continue;
      await query(
        `INSERT INTO skynet.price_feed_sources
           (asset, source, kind, price, reachable, latency_ms, fetched_at, last_error, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW(), $7, NOW())
         ON CONFLICT (asset, source) DO UPDATE SET
           kind       = EXCLUDED.kind,
           price      = COALESCE(EXCLUDED.price, skynet.price_feed_sources.price),
           reachable  = EXCLUDED.reachable,
           latency_ms = EXCLUDED.latency_ms,
           fetched_at = NOW(),
           last_error = EXCLUDED.last_error,
           updated_at = NOW()`,
        [asset.symbol, source.name, source.kind, probe.price, probe.reachable, probe.latencyMs, probe.error]
      );
    }
    if (assessment.status !== 'insufficient_sources') {
      await query(
        `INSERT INTO skynet.price_deviation_history
           (asset, reference_price, max_deviation_pct, depeg_pct, status, checked_at)
         VALUES ($1, $2, $3, $4, $5, NOW())`,
        [asset.symbol, assessment.referencePrice, assessment.maxDeviationPct, assessment.depegPct, assessment.status]
      );
    }
  } catch (err: any) {
    // Tables may not exist yet (migration 162 not applied)
    if (!err?.message?.includes('does not exist')) {
      logger.error('[OracleDeviation] Failed to record check', {
        asset: asset.symbol,
        message: err?.message ?? String(err),
      });
    }
  }
}

async function pruneHistory(): Promise<void> {
  await query(
    `DELETE FROM skynet.price_deviation_history
      WHERE checked_at < NOW() - ($1 || ' days')::interval`,
    [String(HISTORY_RETENTION_DAYS)]
  ).catch(() => {}); // table may not exist yet
}

// ─────────────────────────────────────────────────────────────
// Job entry points
// ─────────────────────────────────────────────────────────────

/**
 * One monitor cycle: probe every source of every watched asset, assess
 * cross-source deviation and peg drift, persist state + history, and
 * raise/resolve alerts. Never throws — per-source failures are recorded as
 * unreachable so one bad feed cannot mask the others.
 */
export async function checkPriceFeeds(): Promise<void> {
  const assets = getWatchedAssets();
  const thresholds = getDeviationThresholds();

  for (const asset of assets) {
    const probes = new Map<string, SourceProbeResult>();
    for (const source of asset.sources) {
      probes.set(source.name, await probeSource(source));
    }

    const samples: SourcePriceSample[] = asset.sources
      .map((source) => ({ source: source.name, price: probes.get(source.name)?.price ?? null }))
      .filter((s): s is { source: string; price: number } => s.price !== null);

    const assessment = assessAsset({
      samples,
      pegUsd: asset.pegUsd,
      warnPct: thresholds.warnPct,
      criticalPct: thresholds.criticalPct,
      depegWarnPct: asset.depegWarnPct,
      depegCriticalPct: asset.depegCriticalPct,
    });

    logger.info('[OracleDeviation] Check result', {
      asset: asset.symbol,
      status: assessment.status,
      referencePrice: assessment.referencePrice,
      maxDeviationPct: assessment.maxDeviationPct,
      depegPct: assessment.depegPct,
      sources: samples.length,
    });

    await recordCheck(asset, probes, assessment);
    await applyAlerts(asset, probes, assessment, thresholds);
  }

  await pruneHistory();
}

/**
 * Read the stored per-source state for the API. `storageReady` is false when
 * migration 162 has not been applied yet (mirrors /api/v1/explorers).
 */
export async function getPriceFeedStates(): Promise<{ rows: PriceSourceRow[]; storageReady: boolean }> {
  try {
    const rows = await queryAll<PriceSourceRow>(
      `SELECT asset, source, kind, price, reachable, latency_ms, fetched_at, last_error
         FROM skynet.price_feed_sources
        ORDER BY asset, source`
    );
    return { rows, storageReady: true };
  } catch (err: any) {
    if (!err?.message?.includes('does not exist')) throw err;
    return { rows: [], storageReady: false };
  }
}

/** Deviation-over-time samples for the dashboard chart, newest last. */
export async function getDeviationHistory(hours: number = 24): Promise<DeviationHistoryRow[]> {
  try {
    return await queryAll<DeviationHistoryRow>(
      `SELECT asset, reference_price, max_deviation_pct, depeg_pct, status, checked_at
         FROM skynet.price_deviation_history
        WHERE checked_at > NOW() - ($1 || ' hours')::interval
        ORDER BY checked_at ASC`,
      [String(hours)]
    );
  } catch (err: any) {
    if (!err?.message?.includes('does not exist')) throw err;
    return [];
  }
}

export function startOracleDeviationMonitor(intervalMs: number = parseInt(process.env.PRICE_WATCH_INTERVAL_MS || '', 10) || DEFAULT_POLL_INTERVAL_MS): void {
  logger.info(`[OracleDeviation] Starting price-feed deviation monitor (${Math.round(intervalMs / 1000)}s interval)`);
  scheduleJob('OracleDeviationMonitor', checkPriceFeeds, {
    intervalMs,
    initialDelayMs: 60_000, // let the app settle before the first probe
  });
}

export function stopOracleDeviationMonitor(): void {
  // Timers are cleared centrally by stopAllManagedJobs() (#375); nothing
  // module-local to release.
}
