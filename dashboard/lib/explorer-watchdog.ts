/**
 * Explorer Freshness Watchdog — Issue #703
 *
 * Probes the public XDC explorer/indexer APIs (xdcscan + blocksscan by
 * default) via the Etherscan-compatible `module=proxy&action=eth_blockNumber`
 * endpoint and records availability, latency, and the latest indexed block in
 * skynet.explorer_watchdog (latest state) and skynet.explorer_watchdog_history
 * (lag-over-time chart data) — migration 140. SkyNet's own chain tip (fleet
 * max block height over recent node_metrics) is the reference; when an
 * explorer's indexed height lags the tip past the warn/critical thresholds a
 * deduped alert fires and auto-resolves on recovery. The /api/v1/explorers
 * endpoint and the dashboard ExplorerFreshnessPanel render the stored state.
 *
 * Configuration (all optional, env-overridable):
 *   EXPLORER_XDCSCAN_URL            default https://api.xdcscan.com/api
 *   EXPLORER_BLOCKSSCAN_URL         default https://api.xdcscan.io/api
 *   EXPLORER_XDCSCAN_API_KEY        optional Etherscan-style API key
 *   EXPLORER_BLOCKSSCAN_API_KEY     optional Etherscan-style API key
 *   EXPLORER_WATCHDOG_INTERVAL_MS   poll interval, default 300000 (5 min)
 *   EXPLORER_LAG_WARN_BLOCKS        default 100  (~3 min at 2 s block time)
 *   EXPLORER_LAG_CRITICAL_BLOCKS    default 900  (~30 min)
 *
 * All database writes are fire-and-forget tolerant: the watchdog tables may
 * not exist yet on older databases, and monitoring must never take the job
 * down.
 */

import { query, queryAll } from '@/lib/db';
import { logger } from '@/lib/logger';
import { scheduleJob } from '@/lib/job-monitor';

export const DEFAULT_XDCSCAN_URL = 'https://api.xdcscan.com/api';
export const DEFAULT_BLOCKSSCAN_URL = 'https://api.xdcscan.io/api';

export const DEFAULT_POLL_INTERVAL_MS = 5 * 60_000;
export const DEFAULT_LAG_WARN_BLOCKS = 100;
export const DEFAULT_LAG_CRITICAL_BLOCKS = 900;
export const PROBE_TIMEOUT_MS = 10_000;
/** History retention for the lag-over-time chart; pruned once per cycle. */
export const HISTORY_RETENTION_DAYS = 7;

export interface ExplorerEndpointConfig {
  name: string;
  url: string;
  apiKey: string | null;
}

export type ExplorerStatus = 'ok' | 'lagging' | 'severely_lagging' | 'unreachable' | 'unknown';

export interface ExplorerAssessment {
  status: ExplorerStatus;
  /** Blocks the explorer's indexed height trails SkyNet's chain tip, null when unknown. */
  lagBlocks: number | null;
}

// ─────────────────────────────────────────────────────────────
// Configuration
// ─────────────────────────────────────────────────────────────

/** Monitored explorer APIs, overridable per environment. */
export function getExplorerEndpoints(env: Record<string, string | undefined> = process.env): ExplorerEndpointConfig[] {
  return [
    {
      name: 'xdcscan',
      url: env.EXPLORER_XDCSCAN_URL || DEFAULT_XDCSCAN_URL,
      apiKey: env.EXPLORER_XDCSCAN_API_KEY || null,
    },
    {
      name: 'blocksscan',
      url: env.EXPLORER_BLOCKSSCAN_URL || DEFAULT_BLOCKSSCAN_URL,
      apiKey: env.EXPLORER_BLOCKSSCAN_API_KEY || null,
    },
  ];
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export interface ExplorerThresholds {
  lagWarnBlocks: number;
  lagCriticalBlocks: number;
}

export function getExplorerThresholds(env: Record<string, string | undefined> = process.env): ExplorerThresholds {
  return {
    lagWarnBlocks: parsePositiveInt(env.EXPLORER_LAG_WARN_BLOCKS, DEFAULT_LAG_WARN_BLOCKS),
    lagCriticalBlocks: parsePositiveInt(env.EXPLORER_LAG_CRITICAL_BLOCKS, DEFAULT_LAG_CRITICAL_BLOCKS),
  };
}

// ─────────────────────────────────────────────────────────────
// Pure parsing / assessment logic (unit tested without network/DB)
// ─────────────────────────────────────────────────────────────

/**
 * Extract the latest indexed block number from an Etherscan-style
 * eth_blockNumber response. Accepts the JSON-RPC shape
 * (`{"result":"0x…"}`) and the plain decimal-string variant some forks
 * return; rejects error payloads and malformed results.
 */
export function parseBlockNumberResponse(body: unknown): number | null {
  if (typeof body !== 'object' || body === null) return null;
  const result = (body as Record<string, unknown>).result;
  if (typeof result === 'number' && Number.isSafeInteger(result) && result >= 0) {
    return result;
  }
  if (typeof result !== 'string') return null;
  const trimmed = result.trim();
  const parsed = trimmed.startsWith('0x') || trimmed.startsWith('0X')
    ? parseInt(trimmed, 16)
    : /^\d+$/.test(trimmed)
      ? parseInt(trimmed, 10)
      : NaN;
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Classify one probe result against SkyNet's chain tip. `chainTip` may be
 * null when no fleet metrics are available — the explorer is then assessed
 * on reachability alone and no lag verdict is possible.
 */
export function assessExplorer(args: {
  reachable: boolean;
  latestBlock: number | null;
  chainTip: number | null;
  lagWarnBlocks: number;
  lagCriticalBlocks: number;
}): ExplorerAssessment {
  const { reachable, latestBlock, chainTip, lagWarnBlocks, lagCriticalBlocks } = args;

  if (!reachable) {
    return { status: 'unreachable', lagBlocks: null };
  }
  if (latestBlock === null || chainTip === null) {
    return { status: 'unknown', lagBlocks: null };
  }

  // An explorer ahead of our tip is fine — our fleet view lags, not theirs.
  const lagBlocks = Math.max(0, chainTip - latestBlock);
  const status: ExplorerStatus =
    lagBlocks >= lagCriticalBlocks ? 'severely_lagging' :
    lagBlocks >= lagWarnBlocks ? 'lagging' : 'ok';

  return { status, lagBlocks };
}

// ─────────────────────────────────────────────────────────────
// Probing
// ─────────────────────────────────────────────────────────────

export interface ExplorerProbeResult {
  reachable: boolean;
  latestBlock: number | null;
  latencyMs: number | null;
  error: string | null;
}

/** Call the explorer's eth_blockNumber API and time it. Never throws. */
export async function probeExplorer(
  endpoint: ExplorerEndpointConfig,
  timeoutMs: number = PROBE_TIMEOUT_MS
): Promise<ExplorerProbeResult> {
  const url = new URL(endpoint.url);
  url.searchParams.set('module', 'proxy');
  url.searchParams.set('action', 'eth_blockNumber');
  if (endpoint.apiKey) url.searchParams.set('apikey', endpoint.apiKey);

  const startedAt = Date.now();
  try {
    const res = await fetch(url.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: 'application/json' },
    });
    const latencyMs = Date.now() - startedAt;
    if (!res.ok) {
      return { reachable: false, latestBlock: null, latencyMs, error: `HTTP ${res.status}` };
    }
    const body: unknown = await res.json().catch(() => null);
    const latestBlock = parseBlockNumberResponse(body);
    if (latestBlock === null) {
      const message = (body as Record<string, unknown> | null)?.message;
      return {
        reachable: false,
        latestBlock: null,
        latencyMs,
        error: typeof message === 'string' ? message : 'Malformed eth_blockNumber response',
      };
    }
    return { reachable: true, latestBlock, latencyMs, error: null };
  } catch (err: any) {
    return {
      reachable: false,
      latestBlock: null,
      latencyMs: Date.now() - startedAt,
      error: err?.message ?? String(err),
    };
  }
}

/**
 * SkyNet's chain tip: the fleet max block height seen in the last 10
 * minutes of node_metrics. Returns null when no recent metrics exist.
 */
export async function getChainTip(): Promise<number | null> {
  try {
    const res = await query(
      `SELECT MAX(block_height) AS tip
         FROM skynet.node_metrics
        WHERE collected_at > NOW() - INTERVAL '10 minutes'`
    );
    const tip = res.rows[0]?.tip;
    return tip === null || tip === undefined ? null : Number(tip);
  } catch (err: any) {
    logger.error('[ExplorerWatchdog] Failed to read chain tip', {
      message: err?.message ?? String(err),
    });
    return null;
  }
}

// ─────────────────────────────────────────────────────────────
// Persistence + alerting
// ─────────────────────────────────────────────────────────────

export interface ExplorerRow {
  explorer: string;
  url: string;
  reachable: boolean | null;
  latency_ms: number | null;
  latest_block: string | number | null;
  chain_tip: string | number | null;
  lag_blocks: string | number | null;
  status: ExplorerStatus;
  checked_at: string | null;
  last_error: string | null;
}

export interface ExplorerHistoryRow {
  explorer: string;
  latency_ms: number | null;
  lag_blocks: string | number | null;
  checked_at: string;
}

function alertFingerprint(kind: 'lag' | 'unreachable', explorer: string): string {
  return `explorer-${kind}-${explorer}`;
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

function formatLag(lagBlocks: number): string {
  // 2 s target block time on XDC — translate the block lag into wall time.
  const seconds = lagBlocks * 2;
  if (seconds >= 3600) return `${lagBlocks} blocks (~${Math.floor(seconds / 3600)}h)`;
  if (seconds >= 60) return `${lagBlocks} blocks (~${Math.floor(seconds / 60)}m)`;
  return `${lagBlocks} blocks (~${seconds}s)`;
}

async function applyAlerts(
  name: string,
  url: string,
  assessment: ExplorerAssessment,
  thresholds: ExplorerThresholds
): Promise<void> {
  // Unreachable — warning; resolves itself once the API answers again.
  if (assessment.status === 'unreachable') {
    await raiseAlert(
      'warning',
      `Explorer unreachable: ${name}`,
      `The ${name} explorer API (${url}) did not answer an eth_blockNumber probe. ` +
        `Users cannot browse blocks/transactions on this explorer.`,
      alertFingerprint('unreachable', name)
    );
  } else {
    await resolveAlert(alertFingerprint('unreachable', name));
  }

  // Lagging — warning past the warn threshold, critical past the critical one.
  if (assessment.status === 'lagging' || assessment.status === 'severely_lagging') {
    const critical = assessment.status === 'severely_lagging';
    await raiseAlert(
      critical ? 'critical' : 'warning',
      `${critical ? 'Explorer severely behind' : 'Explorer behind chain tip'}: ${name}`,
      `The ${name} explorer (${url}) trails SkyNet's chain tip by ${formatLag(assessment.lagBlocks ?? 0)} ` +
        `(warn at ${thresholds.lagWarnBlocks} blocks, critical at ${thresholds.lagCriticalBlocks} blocks). ` +
        `Recently confirmed transactions will not appear on this explorer.`,
      alertFingerprint('lag', name)
    );
  } else {
    await resolveAlert(alertFingerprint('lag', name));
  }
}

async function recordCheck(
  endpoint: ExplorerEndpointConfig,
  probe: ExplorerProbeResult,
  chainTip: number | null,
  assessment: ExplorerAssessment
): Promise<void> {
  const params = [
    endpoint.name,
    endpoint.url,
    probe.reachable,
    probe.latencyMs,
    probe.latestBlock,
    chainTip,
    assessment.lagBlocks,
    assessment.status,
    probe.error,
  ];
  try {
    await query(
      `INSERT INTO skynet.explorer_watchdog
         (explorer, url, reachable, latency_ms, latest_block, chain_tip, lag_blocks, status, checked_at, last_error, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), $9, NOW())
       ON CONFLICT (explorer) DO UPDATE SET
         url          = EXCLUDED.url,
         reachable    = EXCLUDED.reachable,
         latency_ms   = EXCLUDED.latency_ms,
         latest_block = COALESCE(EXCLUDED.latest_block, skynet.explorer_watchdog.latest_block),
         chain_tip    = EXCLUDED.chain_tip,
         lag_blocks   = EXCLUDED.lag_blocks,
         status       = EXCLUDED.status,
         checked_at   = NOW(),
         last_error   = EXCLUDED.last_error,
         updated_at   = NOW()`,
      params
    );
    await query(
      `INSERT INTO skynet.explorer_watchdog_history
         (explorer, reachable, latency_ms, latest_block, chain_tip, lag_blocks, checked_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
      [endpoint.name, probe.reachable, probe.latencyMs, probe.latestBlock, chainTip, assessment.lagBlocks]
    );
  } catch (err: any) {
    // Tables may not exist yet (migration 140 not applied)
    if (!err?.message?.includes('does not exist')) {
      logger.error('[ExplorerWatchdog] Failed to record check', {
        explorer: endpoint.name,
        message: err?.message ?? String(err),
      });
    }
  }
}

async function pruneHistory(): Promise<void> {
  await query(
    `DELETE FROM skynet.explorer_watchdog_history
      WHERE checked_at < NOW() - ($1 || ' days')::interval`,
    [String(HISTORY_RETENTION_DAYS)]
  ).catch(() => {}); // table may not exist yet
}

// ─────────────────────────────────────────────────────────────
// Job entry points
// ─────────────────────────────────────────────────────────────

/**
 * One watchdog cycle: read SkyNet's chain tip, probe every configured
 * explorer, assess lag, persist state + history, and raise/resolve alerts.
 * Never throws — per-explorer failures are recorded as unreachable so one
 * bad host cannot mask the others.
 */
export async function checkExplorers(): Promise<void> {
  const endpoints = getExplorerEndpoints();
  const thresholds = getExplorerThresholds();
  const chainTip = await getChainTip();

  for (const endpoint of endpoints) {
    const probe = await probeExplorer(endpoint);
    const assessment = assessExplorer({
      reachable: probe.reachable,
      latestBlock: probe.latestBlock,
      chainTip,
      ...thresholds,
    });

    logger.info('[ExplorerWatchdog] Probe result', {
      explorer: endpoint.name,
      status: assessment.status,
      latestBlock: probe.latestBlock,
      chainTip,
      lagBlocks: assessment.lagBlocks,
      latencyMs: probe.latencyMs,
      error: probe.error,
    });

    await recordCheck(endpoint, probe, chainTip, assessment);
    await applyAlerts(endpoint.name, endpoint.url, assessment, thresholds);
  }

  await pruneHistory();
}

/**
 * Read the stored watchdog state for the API/UI. `storageReady` is false
 * when migration 140 has not been applied yet, so the panel can show a hint
 * instead of an empty table (mirrors /api/v1/snapshots).
 */
export async function getExplorerStates(): Promise<{ rows: ExplorerRow[]; storageReady: boolean }> {
  try {
    const rows = await queryAll<ExplorerRow>(
      `SELECT explorer, url, reachable, latency_ms, latest_block, chain_tip, lag_blocks,
              status, checked_at, last_error
         FROM skynet.explorer_watchdog
        ORDER BY explorer`
    );
    return { rows, storageReady: true };
  } catch (err: any) {
    if (!err?.message?.includes('does not exist')) throw err;
    return { rows: [], storageReady: false };
  }
}

/** Lag-over-time samples for the dashboard chart, newest last. */
export async function getExplorerLagHistory(hours: number = 24): Promise<ExplorerHistoryRow[]> {
  try {
    return await queryAll<ExplorerHistoryRow>(
      `SELECT explorer, latency_ms, lag_blocks, checked_at
         FROM skynet.explorer_watchdog_history
        WHERE checked_at > NOW() - ($1 || ' hours')::interval
        ORDER BY checked_at ASC`,
      [String(hours)]
    );
  } catch (err: any) {
    if (!err?.message?.includes('does not exist')) throw err;
    return [];
  }
}

export function startExplorerWatchdog(intervalMs: number = parsePositiveInt(process.env.EXPLORER_WATCHDOG_INTERVAL_MS, DEFAULT_POLL_INTERVAL_MS)): void {
  logger.info(`[ExplorerWatchdog] Starting explorer freshness watchdog (${Math.round(intervalMs / 1000)}s interval)`);
  scheduleJob('ExplorerWatchdog', checkExplorers, {
    intervalMs,
    initialDelayMs: 60_000, // let the app settle before the first probe
  });
}

export function stopExplorerWatchdog(): void {
  // Timers are cleared centrally by stopAllManagedJobs() (#375); nothing
  // module-local to release.
}
