/**
 * Explorer Canonical-Head Cross-Validation + Indexed-Data Integrity Audit — Issue #683
 *
 * Complements the freshness watchdog (#703, height/latency only) by checking
 * WHAT the explorers indexed, not just how far:
 *
 *   Canonical-head cross-validation — at each cycle the monitor fetches the
 *   block at the confirmed head height (reference tip minus
 *   EXPLORER_HEAD_CONFIRMATIONS) from SkyNet's reference RPC and from every
 *   configured explorer's Etherscan-compatible
 *   `module=proxy&action=eth_getBlockByNumber` endpoint and compares hashes.
 *   A mismatch means the explorer is following a different fork (or
 *   mis-indexed the block) even though its height looks healthy — a critical
 *   alert fires and auto-resolves on recovery.
 *
 *   Indexed-data integrity audit — a deterministic sample of blocks from a
 *   trailing window below the confirmed head is re-fetched from both sides
 *   and compared hash-for-hash. Missing or differing entries are recorded
 *   as an audit run in skynet.explorer_integrity_runs with the offending
 *   heights in the JSONB details column, so operators can see exactly which
 *   indexed data is bad.
 *
 * Latest head-check state lives in skynet.explorer_head_checks; audit runs
 * in skynet.explorer_integrity_runs (migration 189). GET
 * /api/v1/explorers/integrity exposes both.
 *
 * Configuration (all optional, env-overridable):
 *   EXPLORER_REFERENCE_RPC_URL        canonical-head reference RPC,
 *                                     default: chain registry RPC (XDC_RPC_URL)
 *   EXPLORER_INTEGRITY_INTERVAL_MS    poll interval, default 600000 (10 min)
 *   EXPLORER_HEAD_CONFIRMATIONS       blocks below the tip compared, default 12
 *   EXPLORER_INTEGRITY_SAMPLE_SIZE    audit blocks per explorer, default 8
 *   EXPLORER_INTEGRITY_WINDOW_BLOCKS  audit sampling window, default 900
 *
 * All database writes are fire-and-forget tolerant: the tables may not exist
 * yet on older databases, and monitoring must never take the job down.
 */

import { query, queryAll } from '@/lib/db';
import { logger } from '@/lib/logger';
import { scheduleJob } from '@/lib/job-monitor';
import { seededRandom } from '@/lib/seeded-random';
import { getRpcUrl } from '@/lib/rpc';
import {
  getExplorerEndpoints,
  type ExplorerEndpointConfig,
} from '@/lib/explorer-watchdog';

export const DEFAULT_POLL_INTERVAL_MS = 10 * 60_000;
export const DEFAULT_CONFIRMATIONS = 12;
export const DEFAULT_SAMPLE_SIZE = 8;
export const DEFAULT_WINDOW_BLOCKS = 900;
export const PROBE_TIMEOUT_MS = 10_000;
/** Audit-run retention; pruned once per cycle. */
export const RUN_RETENTION_DAYS = 30;

// ─────────────────────────────────────────────────────────────
// Types + configuration
// ─────────────────────────────────────────────────────────────

/** The fields of a block needed to cross-validate two indexers. */
export interface BlockSummary {
  number: number;
  hash: string;
  parentHash: string;
}

export type HeadCheckStatus = 'match' | 'mismatch' | 'unreachable' | 'unknown';
export type AuditStatus = 'pass' | 'fail' | 'skipped';

export interface IntegrityConfig {
  confirmations: number;
  sampleSize: number;
  windowBlocks: number;
  referenceRpcUrl: string;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function getIntegrityConfig(env: Record<string, string | undefined> = process.env): IntegrityConfig {
  return {
    confirmations: parsePositiveInt(env.EXPLORER_HEAD_CONFIRMATIONS, DEFAULT_CONFIRMATIONS),
    sampleSize: parsePositiveInt(env.EXPLORER_INTEGRITY_SAMPLE_SIZE, DEFAULT_SAMPLE_SIZE),
    windowBlocks: parsePositiveInt(env.EXPLORER_INTEGRITY_WINDOW_BLOCKS, DEFAULT_WINDOW_BLOCKS),
    referenceRpcUrl: env.EXPLORER_REFERENCE_RPC_URL || getRpcUrl(),
  };
}

// ─────────────────────────────────────────────────────────────
// Pure parsing / assessment logic (unit tested without network/DB)
// ─────────────────────────────────────────────────────────────

function normalizeHash(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim().toLowerCase();
  return /^0x[0-9a-f]{64}$/.test(trimmed) ? trimmed : null;
}

function normalizeBlock(number: unknown, hash: unknown, parentHash: unknown): BlockSummary | null {
  if (typeof number !== 'string') return null;
  const parsed = number.startsWith('0x') || number.startsWith('0X')
    ? parseInt(number, 16)
    : /^\d+$/.test(number.trim())
      ? parseInt(number.trim(), 10)
      : NaN;
  const normalizedHash = normalizeHash(hash);
  const normalizedParent = normalizeHash(parentHash);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || !normalizedHash || !normalizedParent) {
    return null;
  }
  return { number: parsed, hash: normalizedHash, parentHash: normalizedParent };
}

/**
 * Extract a block summary from an Etherscan-style
 * `module=proxy&action=eth_getBlockByNumber` response. `result` is the block
 * object (null when the height is not indexed yet); error payloads and
 * malformed shapes are rejected.
 */
export function parseProxyBlockResponse(body: unknown): BlockSummary | null {
  if (typeof body !== 'object' || body === null) return null;
  const result = (body as Record<string, unknown>).result;
  if (typeof result !== 'object' || result === null) return null;
  const block = result as Record<string, unknown>;
  return normalizeBlock(block.number, block.hash, block.parentHash);
}

/**
 * Compare one explorer's block at the confirmed head height against the
 * reference view. When the reference RPC is down no verdict is possible
 * ('unknown'); when the explorer answered but has not indexed the height
 * yet the freshness watchdog (#703) owns the lag alert, so this check
 * reports 'unknown' rather than double-alerting.
 */
export function assessHeadMatch(args: {
  explorerReachable: boolean;
  explorerBlock: BlockSummary | null;
  referenceBlock: BlockSummary | null;
}): { status: HeadCheckStatus } {
  const { explorerReachable, explorerBlock, referenceBlock } = args;

  if (!explorerReachable) return { status: 'unreachable' };
  if (referenceBlock === null || explorerBlock === null) return { status: 'unknown' };
  return { status: explorerBlock.hash === referenceBlock.hash ? 'match' : 'mismatch' };
}

/**
 * Deterministic sample of block heights inside [windowFrom, windowTo],
 * ascending and de-duplicated. The seed makes audits reproducible in tests
 * and keeps every explorer in a cycle on the same heights.
 */
export function buildAuditSample(args: {
  windowFrom: number;
  windowTo: number;
  sampleSize: number;
  seed: string;
}): number[] {
  const { windowFrom, windowTo, sampleSize, seed } = args;
  if (windowTo < windowFrom || sampleSize <= 0) return [];

  const span = windowTo - windowFrom + 1;
  const target = Math.min(sampleSize, span);
  const rand = seededRandom(seed);
  const heights = new Set<number>();
  let guard = target * 20; // span >= target guarantees termination
  while (heights.size < target && guard-- > 0) {
    heights.add(windowFrom + Math.floor(rand() * span));
  }
  return [...heights].sort((a, b) => a - b);
}

/** One sampled block as seen by both sides. */
export interface SampleComparison {
  height: number;
  explorerHash: string | null;
  referenceHash: string | null;
}

/**
 * Verdict for one audit run. Samples where the reference RPC failed to
 * answer are not evidence and are dropped by the caller before this runs;
 * a sample counts as a mismatch when the explorer is missing the block or
 * reports a different hash.
 */
export function assessAudit(comparisons: SampleComparison[]): {
  status: AuditStatus;
  mismatches: number;
} {
  if (comparisons.length === 0) return { status: 'skipped', mismatches: 0 };
  const mismatches = comparisons.filter(
    (c) => c.explorerHash === null || c.explorerHash !== c.referenceHash
  ).length;
  return { status: mismatches > 0 ? 'fail' : 'pass', mismatches };
}

// ─────────────────────────────────────────────────────────────
// Probing
// ─────────────────────────────────────────────────────────────

export interface ExplorerBlockProbe {
  reachable: boolean;
  block: BlockSummary | null;
  latencyMs: number | null;
  error: string | null;
}

/** Fetch one block from the explorer's proxy API and time it. Never throws. */
export async function probeExplorerBlock(
  endpoint: ExplorerEndpointConfig,
  height: number,
  timeoutMs: number = PROBE_TIMEOUT_MS
): Promise<ExplorerBlockProbe> {
  const url = new URL(endpoint.url);
  url.searchParams.set('module', 'proxy');
  url.searchParams.set('action', 'eth_getBlockByNumber');
  url.searchParams.set('tag', `0x${height.toString(16)}`);
  url.searchParams.set('boolean', 'false');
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
      return { reachable: false, block: null, latencyMs, error: `HTTP ${res.status}` };
    }
    const body: unknown = await res.json().catch(() => null);
    const block = parseProxyBlockResponse(body);
    if (block === null) {
      const message = (body as Record<string, unknown> | null)?.message;
      // A well-formed null result means "height not indexed yet" — reachable
      // but no block; anything else is a broken response.
      const result = (body as Record<string, unknown> | null)?.result;
      if (result === null) {
        return { reachable: true, block: null, latencyMs, error: null };
      }
      return {
        reachable: false,
        block: null,
        latencyMs,
        error: typeof message === 'string' ? message : 'Malformed eth_getBlockByNumber response',
      };
    }
    return { reachable: true, block, latencyMs, error: null };
  } catch (err: any) {
    return {
      reachable: false,
      block: null,
      latencyMs: Date.now() - startedAt,
      error: err?.message ?? String(err),
    };
  }
}

async function rpcCall(rpcUrl: string, method: string, params: unknown[]): Promise<any> {
  const res = await fetch(rpcUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`RPC HTTP ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(data.error.message ?? 'RPC error');
  return data.result;
}

/** Reference view: block number + hash from SkyNet's RPC. Never throws. */
export async function getReferenceBlock(
  rpcUrl: string,
  height: number | 'latest'
): Promise<BlockSummary | null> {
  try {
    const tag = height === 'latest' ? 'latest' : `0x${height.toString(16)}`;
    const result = await rpcCall(rpcUrl, 'eth_getBlockByNumber', [tag, false]);
    if (typeof result !== 'object' || result === null) return null;
    return normalizeBlock(result.number, result.hash, result.parentHash);
  } catch (err: any) {
    logger.error('[ExplorerIntegrity] Reference RPC block fetch failed', {
      height,
      message: err?.message ?? String(err),
    });
    return null;
  }
}

/** Reference chain tip. Returns null when the RPC is unreachable. */
export async function getReferenceTip(rpcUrl: string): Promise<number | null> {
  try {
    const result = await rpcCall(rpcUrl, 'eth_blockNumber', []);
    const parsed = typeof result === 'string' ? parseInt(result, 16) : NaN;
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  } catch (err: any) {
    logger.error('[ExplorerIntegrity] Reference RPC eth_blockNumber failed', {
      message: err?.message ?? String(err),
    });
    return null;
  }
}

// ─────────────────────────────────────────────────────────────
// Persistence + alerting
// ─────────────────────────────────────────────────────────────

export interface ExplorerHeadCheckRow {
  explorer: string;
  reference_height: string | number | null;
  explorer_hash: string | null;
  reference_hash: string | null;
  status: HeadCheckStatus;
  latency_ms: number | null;
  checked_at: string | null;
  last_error: string | null;
}

export interface ExplorerIntegrityRunRow {
  id: string | number;
  explorer: string;
  window_from: string | number | null;
  window_to: string | number | null;
  sampled: number;
  mismatches: number;
  status: AuditStatus;
  details: unknown;
  checked_at: string;
}

function alertFingerprint(kind: 'head-mismatch' | 'integrity', explorer: string): string {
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

async function recordHeadCheck(
  endpoint: ExplorerEndpointConfig,
  referenceHeight: number | null,
  referenceBlock: BlockSummary | null,
  probe: ExplorerBlockProbe | null,
  status: HeadCheckStatus
): Promise<void> {
  try {
    await query(
      `INSERT INTO skynet.explorer_head_checks
         (explorer, reference_height, explorer_hash, reference_hash, status, latency_ms, checked_at, last_error, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW(), $7, NOW())
       ON CONFLICT (explorer) DO UPDATE SET
         reference_height = EXCLUDED.reference_height,
         explorer_hash    = COALESCE(EXCLUDED.explorer_hash, skynet.explorer_head_checks.explorer_hash),
         reference_hash   = COALESCE(EXCLUDED.reference_hash, skynet.explorer_head_checks.reference_hash),
         status           = EXCLUDED.status,
         latency_ms       = EXCLUDED.latency_ms,
         checked_at       = NOW(),
         last_error       = EXCLUDED.last_error,
         updated_at       = NOW()`,
      [
        endpoint.name,
        referenceHeight,
        probe?.block?.hash ?? null,
        referenceBlock?.hash ?? null,
        status,
        probe?.latencyMs ?? null,
        probe?.error ?? (status === 'unknown' && !probe ? 'reference RPC unreachable' : null),
      ]
    );
  } catch (err: any) {
    // Table may not exist yet (migration 189 not applied)
    if (!err?.message?.includes('does not exist')) {
      logger.error('[ExplorerIntegrity] Failed to record head check', {
        explorer: endpoint.name,
        message: err?.message ?? String(err),
      });
    }
  }
}

async function recordAuditRun(
  endpoint: ExplorerEndpointConfig,
  windowFrom: number,
  windowTo: number,
  comparisons: SampleComparison[],
  verdict: { status: AuditStatus; mismatches: number }
): Promise<void> {
  const details = comparisons
    .filter((c) => c.explorerHash === null || c.explorerHash !== c.referenceHash)
    .map((c) => ({
      height: c.height,
      explorerHash: c.explorerHash,
      referenceHash: c.referenceHash,
      reason: c.explorerHash === null ? 'missing' : 'hash_mismatch',
    }));
  try {
    await query(
      `INSERT INTO skynet.explorer_integrity_runs
         (explorer, window_from, window_to, sampled, mismatches, status, details, checked_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
      [
        endpoint.name,
        windowFrom,
        windowTo,
        comparisons.length,
        verdict.mismatches,
        verdict.status,
        JSON.stringify(details),
      ]
    );
  } catch (err: any) {
    if (!err?.message?.includes('does not exist')) {
      logger.error('[ExplorerIntegrity] Failed to record audit run', {
        explorer: endpoint.name,
        message: err?.message ?? String(err),
      });
    }
  }
}

async function pruneRuns(): Promise<void> {
  await query(
    `DELETE FROM skynet.explorer_integrity_runs
      WHERE checked_at < NOW() - ($1 || ' days')::interval`,
    [String(RUN_RETENTION_DAYS)]
  ).catch(() => {}); // table may not exist yet
}

async function applyHeadAlert(
  endpoint: ExplorerEndpointConfig,
  status: HeadCheckStatus,
  referenceHeight: number,
  referenceBlock: BlockSummary | null,
  probe: ExplorerBlockProbe
): Promise<void> {
  if (status !== 'mismatch') {
    await resolveAlert(alertFingerprint('head-mismatch', endpoint.name));
    return;
  }
  await raiseAlert(
    'critical',
    `Explorer canonical-head mismatch: ${endpoint.name}`,
    `The ${endpoint.name} explorer (${endpoint.url}) reports block hash ` +
      `${probe.block?.hash ?? 'unknown'} at confirmed height ${referenceHeight}, but SkyNet's ` +
      `reference RPC reports ${referenceBlock?.hash ?? 'unknown'}. The explorer is following a ` +
      `different fork or has mis-indexed the canonical head — balances and transactions shown ` +
      `there cannot be trusted until this resolves.`,
    alertFingerprint('head-mismatch', endpoint.name)
  );
}

async function applyAuditAlert(
  endpoint: ExplorerEndpointConfig,
  verdict: { status: AuditStatus; mismatches: number },
  sampled: number
): Promise<void> {
  if (verdict.status !== 'fail') {
    await resolveAlert(alertFingerprint('integrity', endpoint.name));
    return;
  }
  const severity = verdict.mismatches >= Math.ceil(sampled / 2) ? 'critical' : 'warning';
  await raiseAlert(
    severity,
    `Explorer indexed-data integrity failure: ${endpoint.name}`,
    `The ${endpoint.name} explorer (${endpoint.url}) failed the indexed-data integrity audit: ` +
      `${verdict.mismatches} of ${sampled} sampled blocks are missing or have hashes that differ ` +
      `from SkyNet's reference RPC. Affected heights are recorded in ` +
      `skynet.explorer_integrity_runs.details.`,
    alertFingerprint('integrity', endpoint.name)
  );
}

// ─────────────────────────────────────────────────────────────
// Job entry points
// ─────────────────────────────────────────────────────────────

async function runAudit(
  endpoint: ExplorerEndpointConfig,
  config: IntegrityConfig,
  headHeight: number,
  cycleSeed: string
): Promise<void> {
  const windowTo = headHeight;
  const windowFrom = Math.max(0, windowTo - config.windowBlocks + 1);
  const heights = buildAuditSample({
    windowFrom,
    windowTo,
    sampleSize: config.sampleSize,
    seed: `${cycleSeed}:${endpoint.name}`,
  });

  const comparisons: SampleComparison[] = [];
  for (const height of heights) {
    const [explorerBlock, referenceBlock] = await Promise.all([
      probeExplorerBlock(endpoint, height),
      getReferenceBlock(config.referenceRpcUrl, height),
    ]);
    // A missing reference block is a reference-RPC hiccup, not explorer
    // evidence — drop the sample instead of failing the audit on it.
    if (referenceBlock === null) continue;
    comparisons.push({
      height,
      explorerHash: explorerBlock.block?.hash ?? null,
      referenceHash: referenceBlock.hash,
    });
  }

  const verdict = assessAudit(comparisons);
  logger.info('[ExplorerIntegrity] Audit run', {
    explorer: endpoint.name,
    windowFrom,
    windowTo,
    sampled: comparisons.length,
    status: verdict.status,
    mismatches: verdict.mismatches,
  });

  await recordAuditRun(endpoint, windowFrom, windowTo, comparisons, verdict);
  await applyAuditAlert(endpoint, verdict, comparisons.length);
}

/**
 * One monitor cycle: cross-validate each explorer's canonical head against
 * SkyNet's reference RPC at the confirmed head height, then audit a
 * deterministic sample of indexed blocks below it. Never throws — a dead
 * reference RPC records 'unknown' head checks and skips the cycle, and
 * per-explorer failures are recorded without masking the others.
 */
export async function checkExplorerIntegrity(): Promise<void> {
  const config = getIntegrityConfig();
  const endpoints = getExplorerEndpoints();
  const cycleSeed = new Date().toISOString().slice(0, 13); // hourly bucket

  const tip = await getReferenceTip(config.referenceRpcUrl);
  const headHeight = tip !== null ? tip - config.confirmations : null;
  const referenceHead =
    headHeight !== null && headHeight >= 0
      ? await getReferenceBlock(config.referenceRpcUrl, headHeight)
      : null;

  for (const endpoint of endpoints) {
    if (headHeight === null || headHeight < 0) {
      // No reference tip — no verdict possible for anyone this cycle.
      await recordHeadCheck(endpoint, null, null, null, 'unknown');
      continue;
    }

    const probe = await probeExplorerBlock(endpoint, headHeight);
    const { status } = assessHeadMatch({
      explorerReachable: probe.reachable,
      explorerBlock: probe.block,
      referenceBlock: referenceHead,
    });

    logger.info('[ExplorerIntegrity] Head check', {
      explorer: endpoint.name,
      status,
      referenceHeight: headHeight,
      explorerHash: probe.block?.hash ?? null,
      referenceHash: referenceHead?.hash ?? null,
      latencyMs: probe.latencyMs,
      error: probe.error,
    });

    await recordHeadCheck(endpoint, headHeight, referenceHead, probe, status);
    await applyHeadAlert(endpoint, status, headHeight, referenceHead, probe);

    // The audit compares against per-height reference blocks, so it can run
    // even when the head comparison was inconclusive.
    await runAudit(endpoint, config, headHeight, cycleSeed);
  }

  await pruneRuns();
}

/**
 * Read the stored head-check state for the API/UI. `storageReady` is false
 * when migration 189 has not been applied yet, so callers can show a hint
 * instead of an empty table (mirrors /api/v1/explorers).
 */
export async function getHeadCheckStates(): Promise<{ rows: ExplorerHeadCheckRow[]; storageReady: boolean }> {
  try {
    const rows = await queryAll<ExplorerHeadCheckRow>(
      `SELECT explorer, reference_height, explorer_hash, reference_hash,
              status, latency_ms, checked_at, last_error
         FROM skynet.explorer_head_checks
        ORDER BY explorer`
    );
    return { rows, storageReady: true };
  } catch (err: any) {
    if (!err?.message?.includes('does not exist')) throw err;
    return { rows: [], storageReady: false };
  }
}

/** Recent audit runs across all explorers, newest first. */
export async function getIntegrityRuns(limit: number = 50): Promise<ExplorerIntegrityRunRow[]> {
  try {
    return await queryAll<ExplorerIntegrityRunRow>(
      `SELECT id, explorer, window_from, window_to, sampled, mismatches, status, details, checked_at
         FROM skynet.explorer_integrity_runs
        ORDER BY checked_at DESC
        LIMIT $1`,
      [limit]
    );
  } catch (err: any) {
    if (!err?.message?.includes('does not exist')) throw err;
    return [];
  }
}

export function startExplorerIntegrityMonitor(
  intervalMs: number = parsePositiveInt(process.env.EXPLORER_INTEGRITY_INTERVAL_MS, DEFAULT_POLL_INTERVAL_MS)
): void {
  logger.info(`[ExplorerIntegrity] Starting explorer integrity monitor (${Math.round(intervalMs / 1000)}s interval)`);
  scheduleJob('ExplorerIntegrityMonitor', checkExplorerIntegrity, {
    intervalMs,
    initialDelayMs: 90_000, // let the app + reference RPC settle before the first cycle
  });
}

export function stopExplorerIntegrityMonitor(): void {
  // Timers are cleared centrally by stopAllManagedJobs() (#375); nothing
  // module-local to release.
}
