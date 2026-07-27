/**
 * Issue #676: Exchange reserve, whale-flow and dormancy monitoring.
 *
 * Watches live in skynet.exchange_wallets / skynet.dormancy_watches and the
 * per-chain scan cursor in skynet.exchange_flow_state (migration 204). This
 * poller runs every 60 s as a background job and, per chain with at least
 * one active watch:
 *
 *   1. Exchange reserves — eth_getBalance for every active exchange wallet
 *      is appended to skynet.exchange_reserve_snapshots (the reserve time
 *      series behind /api/v1/exchange-flows). A drop at/above
 *      reserve_drop_threshold_pct (0 = disabled) between consecutive polls
 *      fires one 'exchange_reserve' alert via the canonical alert engine
 *      (fireExchangeReserveAlert in lib/alert-engine.ts).
 *
 *   2. Whale flows — blocks since the shared per-chain cursor
 *      (exchange_flow_state.last_scanned_block, bounded by
 *      MAX_BLOCKS_PER_SCAN) are scanned for large native-XDC transfers. A
 *      transfer to/from a watched exchange wallet at/above that wallet's
 *      whale_threshold_wei is recorded as 'exchange_inflow' /
 *      'exchange_outflow'; any other transfer at/above the chain-wide
 *      default (WHALE_FLOW_DEFAULT_THRESHOLD_XDC) is recorded as
 *      'whale_transfer'. New rows fire a 'whale_flow' alert; the
 *      (chain_id, tx_hash, flow_type) dedup key makes re-scans idempotent.
 *
 *   3. Dormancy — the same scan checks every sender against
 *      skynet.dormancy_watches. The first observed send baselines
 *      last_active_* without alerting (we cannot prove dormancy before the
 *      watch existed); a later send after a gap of >= dormant_after_days
 *      fires a 'dormancy_wake' alert.
 *
 * The first cycle for a chain baselines the scan cursor at the chain tip —
 * no historical catch-up scan, so a fresh deploy never fires a burst of
 * stale alerts.
 *
 * Degradation contract: the upstream XDC RPC is known to 502/403, so NO RPC
 * or DB failure may crash the job or the process. A failed chain marks its
 * exchange wallets errored (last_error + consecutive_failures) and the
 * state is left alone so the next cycle retries; wallets recover
 * automatically on the first successful poll. All node-reported strings
 * (tx hashes, addresses, block numbers, values) are validated before use —
 * RPC output is hostile input.
 */

import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { reportJobRun } from './job-monitor';
import { parseHexBlockNumber } from './rpc-probes';
import { rpcUrlForChain } from './contract-watches';
import {
  fireDormancyWakeAlert,
  fireExchangeReserveAlert,
  fireWhaleFlowAlert,
  type AlertSeverity,
  type DormancyWakeAlertInput,
  type ExchangeReserveAlertInput,
  type WhaleFlowAlertInput,
} from './alert-engine';

// ─────────────────────────────────────────────────────────────
// Types + tuning
// ─────────────────────────────────────────────────────────────

export type WhaleFlowType = 'exchange_inflow' | 'exchange_outflow' | 'whale_transfer';

export interface ExchangeWallet {
  id: number;
  address: string;
  label: string;
  exchange: string;
  chainId: number;
  /** 0-100; 0 disables reserve-drop alerting. */
  reserveDropThresholdPct: number;
  /** Decimal wei string; '0' = use the chain-wide default threshold. */
  whaleThresholdWei: string;
  severity: AlertSeverity;
  isActive: boolean;
  /** Decimal wei string; null until the first successful poll. */
  lastBalanceWei: string | null;
  lastBalanceAt: string | null;
  lastCheckedBlock: number | null;
  lastError: string | null;
  consecutiveFailures: number;
  createdAt: string;
  updatedAt: string;
}

export interface DormancyWatch {
  id: number;
  address: string;
  label: string;
  chainId: number;
  dormantAfterDays: number;
  /** Decimal wei string; sends below this do not count as activity. */
  minAmountWei: string;
  severity: AlertSeverity;
  isActive: boolean;
  lastActiveBlock: number | null;
  lastActiveAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ClassifiedFlow {
  flowType: WhaleFlowType;
  exchangeWalletId: number | null;
}

export interface ExchangeFlowsPollSummary {
  activeWallets: number;
  activeDormancyWatches: number;
  snapshotsTaken: number;
  reserveAlerts: number;
  blocksScanned: number;
  whaleFlows: number;
  dormancyWakes: number;
  alertsFired: number;
  /** Wallets left in errored state this run. */
  errored: number;
  /** True when the migration-204 tables are missing (not applied yet). */
  tableMissing: boolean;
}

const RPC_TIMEOUT_MS = 10_000;
/** Bound the per-cycle block scan so a long outage doesn't produce a huge
 *  catch-up scan (and a burst of stale whale-flow alerts). */
export const MAX_BLOCKS_PER_SCAN = 250;

/** Chain-wide default whale threshold: 100,000 XDC, overridable via env. */
export const DEFAULT_WHALE_THRESHOLD_WEI: string = (() => {
  const xdc = Number(process.env.WHALE_FLOW_DEFAULT_THRESHOLD_XDC ?? '100000');
  const safe = Number.isFinite(xdc) && xdc > 0 ? xdc : 100000;
  return (BigInt(Math.floor(safe)) * 10n ** 18n).toString(10);
})();

const HEX_32_BYTES = /^0x[0-9a-fA-F]{64}$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HEX_QUANTITY = /^0x[0-9a-fA-F]+$/;

// ─────────────────────────────────────────────────────────────
// Row mapping (SELECT-list order must match)
// ─────────────────────────────────────────────────────────────

export const EXCHANGE_WALLET_COLUMNS = `
  id, address, label, exchange, chain_id, reserve_drop_threshold_pct,
  whale_threshold_wei, severity, is_active, last_balance_wei,
  last_balance_at, last_checked_block, last_error, consecutive_failures,
  created_at, updated_at
`;

export const DORMANCY_WATCH_COLUMNS = `
  id, address, label, chain_id, dormant_after_days, min_amount_wei, severity,
  is_active, last_active_block, last_active_at, created_at, updated_at
`;

export function rowToExchangeWallet(r: any): ExchangeWallet {
  return {
    id: Number(r.id),
    address: String(r.address).toLowerCase(),
    label: String(r.label),
    exchange: String(r.exchange),
    chainId: Number(r.chain_id),
    reserveDropThresholdPct:
      r.reserve_drop_threshold_pct != null ? Number(r.reserve_drop_threshold_pct) : 0,
    whaleThresholdWei: r.whale_threshold_wei != null ? String(r.whale_threshold_wei) : '0',
    severity: (r.severity || 'warning') as AlertSeverity,
    isActive: Boolean(r.is_active),
    lastBalanceWei: r.last_balance_wei != null ? String(r.last_balance_wei) : null,
    lastBalanceAt: r.last_balance_at ?? null,
    lastCheckedBlock:
      r.last_checked_block != null ? Number(r.last_checked_block) : null,
    lastError: r.last_error ?? null,
    consecutiveFailures: Number(r.consecutive_failures ?? 0),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export function rowToDormancyWatch(r: any): DormancyWatch {
  return {
    id: Number(r.id),
    address: String(r.address).toLowerCase(),
    label: String(r.label),
    chainId: Number(r.chain_id),
    dormantAfterDays: Number(r.dormant_after_days ?? 90),
    minAmountWei: r.min_amount_wei != null ? String(r.min_amount_wei) : '0',
    severity: (r.severity || 'warning') as AlertSeverity,
    isActive: Boolean(r.is_active),
    lastActiveBlock: r.last_active_block != null ? Number(r.last_active_block) : null,
    lastActiveAt: r.last_active_at ?? null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

// ─────────────────────────────────────────────────────────────
// Pure classification helpers (unit-tested without RPC/DB)
// ─────────────────────────────────────────────────────────────

/**
 * Percentage drop between two balances, or null when no drop occurred or
 * the previous balance is zero/unknown. Computed in basis-point integer
 * math — wei strings are never parsed as floats.
 */
export function computeReserveDropPct(prevWei: string, newWei: string): number | null {
  try {
    const prev = BigInt(prevWei);
    const next = BigInt(newWei);
    if (prev <= 0n || next >= prev) return null;
    const dropBps = ((prev - next) * 10000n) / prev;
    return Number(dropBps) / 100;
  } catch {
    return null;
  }
}

/**
 * Classify one scanned transaction into whale-flow events. A watched
 * exchange wallet as `to` yields an inflow, as `from` an outflow (each
 * gated on that wallet's own threshold); anything else at/above the
 * chain-wide default yields a plain whale_transfer. Returns an empty list
 * for uninteresting or malformed txs — RPC output is hostile input.
 */
export function classifyTxFlows(
  tx: any,
  walletsByAddress: Map<string, ExchangeWallet>,
  defaultThresholdWei: string
): ClassifiedFlow[] {
  if (!tx || typeof tx !== 'object') return [];
  if (typeof tx.value !== 'string' || !HEX_QUANTITY.test(tx.value)) return [];
  const value = BigInt(tx.value);
  if (value <= 0n) return [];

  const from = typeof tx.from === 'string' ? tx.from.toLowerCase() : null;
  const to = typeof tx.to === 'string' ? tx.to.toLowerCase() : null;

  const flows: ClassifiedFlow[] = [];
  const thresholdFor = (w: ExchangeWallet): bigint =>
    w.whaleThresholdWei !== '0' ? BigInt(w.whaleThresholdWei) : BigInt(defaultThresholdWei);

  const fromWallet = from != null && EVM_ADDRESS.test(from) ? walletsByAddress.get(from) : undefined;
  const toWallet = to != null && EVM_ADDRESS.test(to) ? walletsByAddress.get(to) : undefined;

  if (fromWallet && value >= thresholdFor(fromWallet)) {
    flows.push({ flowType: 'exchange_outflow', exchangeWalletId: fromWallet.id });
  }
  if (toWallet && value >= thresholdFor(toWallet)) {
    flows.push({ flowType: 'exchange_inflow', exchangeWalletId: toWallet.id });
  }
  if (flows.length === 0 && value >= BigInt(defaultThresholdWei)) {
    flows.push({ flowType: 'whale_transfer', exchangeWalletId: null });
  }
  return flows;
}

/**
 * Dormancy verdict for a watched address observed sending at `nowMs`.
 * 'baseline' — first observed activity, just record it. 'wake' — the gap
 * since the last observed activity is >= dormantAfterDays. 'active' —
 * still inside the dormancy window.
 */
export function dormancyVerdict(
  watch: DormancyWatch,
  nowMs: number
): 'baseline' | 'wake' | 'active' {
  if (watch.lastActiveAt == null) return 'baseline';
  const gapMs = nowMs - new Date(watch.lastActiveAt).getTime();
  return gapMs >= watch.dormantAfterDays * 24 * 60 * 60 * 1000 ? 'wake' : 'active';
}

// ─────────────────────────────────────────────────────────────
// JSON-RPC helper — never throws
// ─────────────────────────────────────────────────────────────

function sanitizeError(err: unknown, maxLen = 300): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, maxLen);
}

interface RpcOutcome {
  ok: boolean;
  result?: unknown;
  error?: string;
}

async function jsonRpcCall(
  rpcUrl: string,
  method: string,
  params: unknown[],
  fetchImpl: typeof fetch
): Promise<RpcOutcome> {
  try {
    const res = await fetchImpl(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });

    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }

    const data: any = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') {
      return { ok: false, error: 'invalid_json' };
    }
    if (data.error) {
      const rpcMsg =
        typeof data.error === 'object' && data.error !== null
          ? String((data.error as any).message ?? 'rpc_error')
          : String(data.error);
      return { ok: false, error: sanitizeError(rpcMsg) };
    }
    return { ok: true, result: data.result };
  } catch (err: any) {
    return {
      ok: false,
      error: sanitizeError(
        err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : err
      ),
    };
  }
}

// ─────────────────────────────────────────────────────────────
// Poller
// ─────────────────────────────────────────────────────────────

type QueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;
type FireReserveFn = (input: ExchangeReserveAlertInput) => Promise<number | null>;
type FireWhaleFn = (input: WhaleFlowAlertInput) => Promise<number | null>;
type FireDormancyFn = (input: DormancyWakeAlertInput) => Promise<number | null>;

export interface ExchangeFlowsPollDeps {
  queryFn?: QueryFn;
  fetchImpl?: typeof fetch;
  fireReserveFn?: FireReserveFn;
  fireWhaleFn?: FireWhaleFn;
  fireDormancyFn?: FireDormancyFn;
  rpcUrlForChain?: (chainId: number) => string | null;
  /** Chain-wide default whale threshold (decimal wei); tests inject this. */
  defaultWhaleThresholdWei?: string;
  /** Injectable clock for dormancy-gap tests. */
  nowMs?: number;
}

function isMissingTable(err: any): boolean {
  return !!err?.message?.includes('does not exist');
}

async function markWalletErrored(
  queryFn: QueryFn,
  wallet: ExchangeWallet,
  message: string
): Promise<void> {
  await queryFn(
    `UPDATE skynet.exchange_wallets
        SET last_error = $2,
            consecutive_failures = consecutive_failures + 1,
            updated_at = NOW()
      WHERE id = $1`,
    [wallet.id, message.slice(0, 500)]
  );
  logger.warn('[ExchangeFlows] wallet errored', {
    walletId: wallet.id,
    label: wallet.label,
    error: message.slice(0, 200),
  });
}

interface ScannedTx {
  hash: string;
  from: string | null;
  to: string | null;
  valueWei: string;
  raw: any;
}

/**
 * One poll cycle over all active watches. Never throws.
 * Deps are injectable for tests; production uses lib/db + global fetch.
 */
export async function pollExchangeFlows(
  deps: ExchangeFlowsPollDeps = {}
): Promise<ExchangeFlowsPollSummary> {
  const queryFn: QueryFn = deps.queryFn ?? query;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const fireReserveFn: FireReserveFn = deps.fireReserveFn ?? fireExchangeReserveAlert;
  const fireWhaleFn: FireWhaleFn = deps.fireWhaleFn ?? fireWhaleFlowAlert;
  const fireDormancyFn: FireDormancyFn = deps.fireDormancyFn ?? fireDormancyWakeAlert;
  const urlForChain = deps.rpcUrlForChain ?? rpcUrlForChain;
  const defaultThresholdWei = deps.defaultWhaleThresholdWei ?? DEFAULT_WHALE_THRESHOLD_WEI;
  const nowMs = deps.nowMs ?? Date.now();

  const summary: ExchangeFlowsPollSummary = {
    activeWallets: 0,
    activeDormancyWatches: 0,
    snapshotsTaken: 0,
    reserveAlerts: 0,
    blocksScanned: 0,
    whaleFlows: 0,
    dormancyWakes: 0,
    alertsFired: 0,
    errored: 0,
    tableMissing: false,
  };

  let wallets: ExchangeWallet[];
  let dormancyWatches: DormancyWatch[];
  try {
    const res = await queryFn(
      `SELECT ${EXCHANGE_WALLET_COLUMNS} FROM skynet.exchange_wallets WHERE is_active ORDER BY id`
    );
    wallets = res.rows.map(rowToExchangeWallet);
    const dres = await queryFn(
      `SELECT ${DORMANCY_WATCH_COLUMNS} FROM skynet.dormancy_watches WHERE is_active ORDER BY id`
    );
    dormancyWatches = dres.rows.map(rowToDormancyWatch);
  } catch (err: any) {
    if (isMissingTable(err)) {
      // Migration 204 not applied yet — idle quietly, this is expected pre-deploy.
      summary.tableMissing = true;
      return summary;
    }
    logger.error('[ExchangeFlows] failed to load watches',
      err instanceof Error ? err : new Error(String(err)));
    return summary;
  }

  summary.activeWallets = wallets.length;
  summary.activeDormancyWatches = dormancyWatches.length;
  if (wallets.length === 0 && dormancyWatches.length === 0) return summary;

  const chainIds = [...new Set([
    ...wallets.map((w) => w.chainId),
    ...dormancyWatches.map((w) => w.chainId),
  ])];

  for (const chainId of chainIds) {
    const chainWallets = wallets.filter((w) => w.chainId === chainId);
    const chainDormancy = dormancyWatches.filter((w) => w.chainId === chainId);
    try {
      await pollChain(queryFn, fetchImpl, {
        chainId,
        wallets: chainWallets,
        dormancyWatches: chainDormancy,
        defaultThresholdWei,
        nowMs,
        urlForChain,
        fireReserveFn,
        fireWhaleFn,
        fireDormancyFn,
        summary,
      });
    } catch (err: any) {
      // Per-chain isolation: a bad row/DB hiccup must not kill the cycle.
      logger.error('[ExchangeFlows] poll failed for chain',
        err instanceof Error ? err : new Error(String(err)),
        { chainId });
      summary.errored += chainWallets.length;
      for (const wallet of chainWallets) {
        await markWalletErrored(queryFn, wallet, sanitizeError(err)).catch(() => {});
      }
    }
  }

  return summary;
}

interface ChainPollCtx {
  chainId: number;
  wallets: ExchangeWallet[];
  dormancyWatches: DormancyWatch[];
  defaultThresholdWei: string;
  nowMs: number;
  urlForChain: (chainId: number) => string | null;
  fireReserveFn: FireReserveFn;
  fireWhaleFn: FireWhaleFn;
  fireDormancyFn: FireDormancyFn;
  summary: ExchangeFlowsPollSummary;
}

async function pollChain(
  queryFn: QueryFn,
  fetchImpl: typeof fetch,
  ctx: ChainPollCtx
): Promise<void> {
  const { chainId, wallets, summary } = ctx;
  const rpcUrl = ctx.urlForChain(chainId);
  if (!rpcUrl) {
    summary.errored += wallets.length;
    for (const wallet of wallets) {
      await markWalletErrored(queryFn, wallet, `unsupported chain_id ${chainId}`);
    }
    return;
  }

  const tipRes = await jsonRpcCall(rpcUrl, 'eth_blockNumber', [], fetchImpl);
  const tip = tipRes.ok ? parseHexBlockNumber(tipRes.result) : null;
  if (tip == null) {
    summary.errored += wallets.length;
    for (const wallet of wallets) {
      await markWalletErrored(
        queryFn,
        wallet,
        `eth_blockNumber failed: ${tipRes.ok ? 'malformed result' : tipRes.error}`
      );
    }
    return;
  }

  // ── Whale-flow + dormancy block scan ──────────────────────────────────
  await scanBlocks(queryFn, fetchImpl, rpcUrl, tip, ctx);

  // ── Exchange reserve snapshots + drop alerts ──────────────────────────
  for (const wallet of wallets) {
    try {
      await pollWalletReserve(queryFn, fetchImpl, rpcUrl, tip, wallet, ctx);
    } catch (err: any) {
      summary.errored++;
      logger.error('[ExchangeFlows] reserve poll failed for wallet',
        err instanceof Error ? err : new Error(String(err)),
        { walletId: wallet.id });
      await markWalletErrored(queryFn, wallet, sanitizeError(err)).catch(() => {});
    }
  }
}

async function scanBlocks(
  queryFn: QueryFn,
  fetchImpl: typeof fetch,
  rpcUrl: string,
  tip: number,
  ctx: ChainPollCtx
): Promise<void> {
  const { chainId, summary } = ctx;

  // Shared per-chain cursor; NULL = first cycle → baseline at the tip, no
  // historical catch-up scan (a fresh deploy must not fire stale alerts).
  let cursor: number | null = null;
  try {
    const res = await queryFn(
      `SELECT last_scanned_block FROM skynet.exchange_flow_state WHERE chain_id = $1`,
      [chainId]
    );
    cursor = res.rows[0]?.last_scanned_block != null
      ? Number(res.rows[0].last_scanned_block)
      : null;
  } catch (err: any) {
    if (isMissingTable(err)) return; // pre-migration: skip the scan quietly
    throw err;
  }

  if (cursor == null) {
    await queryFn(
      `INSERT INTO skynet.exchange_flow_state (chain_id, last_scanned_block, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (chain_id)
       DO UPDATE SET last_scanned_block = EXCLUDED.last_scanned_block, updated_at = NOW()`,
      [chainId, tip]
    );
    return;
  }

  const fromBlock = Math.max(cursor + 1, tip - MAX_BLOCKS_PER_SCAN + 1);
  if (fromBlock > tip) {
    // Nothing new — still touch the cursor so updated_at reflects liveness.
    await queryFn(
      `UPDATE skynet.exchange_flow_state SET updated_at = NOW() WHERE chain_id = $1`,
      [chainId]
    );
    return;
  }

  const walletsByAddress = new Map(ctx.wallets.map((w) => [w.address, w]));
  const dormancyByAddress = new Map(ctx.dormancyWatches.map((w) => [w.address, w]));

  for (let block = fromBlock; block <= tip; block++) {
    const res = await jsonRpcCall(
      rpcUrl,
      'eth_getBlockByNumber',
      [`0x${block.toString(16)}`, true],
      fetchImpl
    );
    if (!res.ok) {
      // Skip the block but keep scanning — a pruned/unavailable block must
      // not stall the cursor forever.
      logger.warn('[ExchangeFlows] block fetch failed', { chainId, block, error: res.error });
      continue;
    }
    summary.blocksScanned++;

    const txs = (res.result as any)?.transactions;
    if (!Array.isArray(txs)) continue;

    for (const tx of txs) {
      const scanned = validateScannedTx(tx);
      if (scanned == null) continue;

      // ── Dormancy ──────────────────────────────────────────────────────
      if (scanned.from != null) {
        const watch = dormancyByAddress.get(scanned.from);
        if (watch && BigInt(scanned.valueWei) >= BigInt(watch.minAmountWei)) {
          await handleDormancyActivity(queryFn, watch, scanned, block, ctx);
        }
      }

      // ── Whale flows ───────────────────────────────────────────────────
      const flows = classifyTxFlows(tx, walletsByAddress, ctx.defaultThresholdWei);
      for (const flow of flows) {
        await recordWhaleFlow(queryFn, chainId, scanned, block, flow, ctx);
      }
    }
  }

  await queryFn(
    `INSERT INTO skynet.exchange_flow_state (chain_id, last_scanned_block, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (chain_id)
     DO UPDATE SET last_scanned_block = EXCLUDED.last_scanned_block, updated_at = NOW()`,
    [chainId, tip]
  );
}

/** Validate a tx from eth_getBlockByNumber; null when malformed/valueless. */
function validateScannedTx(tx: any): ScannedTx | null {
  if (!tx || typeof tx !== 'object') return null;
  if (typeof tx.hash !== 'string' || !HEX_32_BYTES.test(tx.hash)) return null;
  if (typeof tx.value !== 'string' || !HEX_QUANTITY.test(tx.value)) return null;
  const value = BigInt(tx.value);
  if (value <= 0n) return null;
  const from = typeof tx.from === 'string' && EVM_ADDRESS.test(tx.from)
    ? tx.from.toLowerCase()
    : null;
  const to = typeof tx.to === 'string' && EVM_ADDRESS.test(tx.to)
    ? tx.to.toLowerCase()
    : null;
  return { hash: tx.hash.toLowerCase(), from, to, valueWei: value.toString(10), raw: tx };
}

async function handleDormancyActivity(
  queryFn: QueryFn,
  watch: DormancyWatch,
  tx: ScannedTx,
  block: number,
  ctx: ChainPollCtx
): Promise<void> {
  const verdict = dormancyVerdict(watch, ctx.nowMs);

  if (verdict === 'wake') {
    ctx.summary.dormancyWakes++;
    try {
      const alertId = await ctx.fireDormancyFn({
        watchId: watch.id,
        label: watch.label,
        address: watch.address,
        chainId: watch.chainId,
        dormantAfterDays: watch.dormantAfterDays,
        lastActiveAt: watch.lastActiveAt!,
        amountWei: tx.valueWei,
        destination: tx.to ?? 'unknown',
        txHash: tx.hash,
        severity: watch.severity,
        blockNumber: block,
      });
      if (alertId != null) ctx.summary.alertsFired++;
    } catch (err: any) {
      logger.error('[ExchangeFlows] failed to fire dormancy alert',
        err instanceof Error ? err : new Error(String(err)),
        { watchId: watch.id });
    }
  }

  // Any observed send (baseline, wake or routine activity) moves the
  // activity marker forward so the gap is measured from the latest send.
  await queryFn(
    `UPDATE skynet.dormancy_watches
        SET last_active_block = $2,
            last_active_at = NOW(),
            updated_at = NOW()
      WHERE id = $1`,
    [watch.id, block]
  );
  // Keep the in-memory copy current for later txs in the same scan.
  watch.lastActiveBlock = block;
  watch.lastActiveAt = new Date(ctx.nowMs).toISOString();
}

async function recordWhaleFlow(
  queryFn: QueryFn,
  chainId: number,
  tx: ScannedTx,
  block: number,
  flow: ClassifiedFlow,
  ctx: ChainPollCtx
): Promise<void> {
  // Dedup key (chain_id, tx_hash, flow_type): a re-scan never double-alerts.
  const inserted = await queryFn(
    `INSERT INTO skynet.whale_flow_events
       (chain_id, tx_hash, block_number, from_address, to_address, amount_wei,
        flow_type, exchange_wallet_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (chain_id, tx_hash, flow_type) DO NOTHING
     RETURNING id`,
    [
      chainId,
      tx.hash,
      block,
      tx.from ?? '0x0000000000000000000000000000000000000000',
      tx.to,
      tx.valueWei,
      flow.flowType,
      flow.exchangeWalletId,
    ]
  );
  if (inserted.rows.length === 0) return; // already recorded

  ctx.summary.whaleFlows++;
  const wallet = flow.exchangeWalletId != null
    ? ctx.wallets.find((w) => w.id === flow.exchangeWalletId)
    : undefined;
  try {
    const alertId = await ctx.fireWhaleFn({
      chainId,
      txHash: tx.hash,
      blockNumber: block,
      fromAddress: tx.from ?? 'unknown',
      toAddress: tx.to ?? 'contract creation',
      amountWei: tx.valueWei,
      flowType: flow.flowType,
      exchangeLabel: wallet != null ? `${wallet.exchange} — ${wallet.label}` : null,
      severity: wallet?.severity ?? 'warning',
    });
    if (alertId != null) ctx.summary.alertsFired++;
  } catch (err: any) {
    logger.error('[ExchangeFlows] failed to fire whale-flow alert',
      err instanceof Error ? err : new Error(String(err)),
      { txHash: tx.hash, flowType: flow.flowType });
  }
}

async function pollWalletReserve(
  queryFn: QueryFn,
  fetchImpl: typeof fetch,
  rpcUrl: string,
  tip: number,
  wallet: ExchangeWallet,
  ctx: ChainPollCtx
): Promise<void> {
  const { summary } = ctx;

  const balanceRes = await jsonRpcCall(
    rpcUrl,
    'eth_getBalance',
    [wallet.address, 'latest'],
    fetchImpl
  );
  if (!balanceRes.ok || typeof balanceRes.result !== 'string' ||
      !HEX_QUANTITY.test(balanceRes.result)) {
    summary.errored++;
    await markWalletErrored(
      queryFn,
      wallet,
      `eth_getBalance failed: ${balanceRes.ok ? 'malformed result' : balanceRes.error}`
    );
    return;
  }
  const balanceWei = BigInt(balanceRes.result).toString(10);

  // Reserve time series for the panel.
  await queryFn(
    `INSERT INTO skynet.exchange_reserve_snapshots
       (wallet_id, chain_id, balance_wei, block_number)
     VALUES ($1, $2, $3, $4)`,
    [wallet.id, wallet.chainId, balanceWei, tip]
  );
  summary.snapshotsTaken++;

  // Reserve-drop alert: first successful poll baselines without alerting.
  if (wallet.lastBalanceWei != null && wallet.reserveDropThresholdPct > 0) {
    const dropPct = computeReserveDropPct(wallet.lastBalanceWei, balanceWei);
    if (dropPct != null && dropPct >= wallet.reserveDropThresholdPct) {
      summary.reserveAlerts++;
      try {
        const alertId = await ctx.fireReserveFn({
          walletId: wallet.id,
          label: wallet.label,
          exchange: wallet.exchange,
          address: wallet.address,
          chainId: wallet.chainId,
          previousBalanceWei: wallet.lastBalanceWei,
          newBalanceWei: balanceWei,
          dropPct,
          thresholdPct: wallet.reserveDropThresholdPct,
          severity: wallet.severity,
          blockNumber: tip,
        });
        if (alertId != null) summary.alertsFired++;
      } catch (err: any) {
        logger.error('[ExchangeFlows] failed to fire reserve alert',
          err instanceof Error ? err : new Error(String(err)),
          { walletId: wallet.id });
      }
    }
  }

  // Persist the new state; clears any errored state.
  await queryFn(
    `UPDATE skynet.exchange_wallets
        SET last_balance_wei = $2,
            last_balance_at = NOW(),
            last_checked_block = $3,
            last_error = NULL,
            consecutive_failures = 0,
            updated_at = NOW()
      WHERE id = $1`,
    [wallet.id, balanceWei, tip]
  );
}

// ─────────────────────────────────────────────────────────────
// Scheduler — 60 s background job (services/background-jobs.ts)
// ─────────────────────────────────────────────────────────────

let _watchInterval: NodeJS.Timeout | null = null;
let _bootTimeout: NodeJS.Timeout | null = null;

export function startExchangeFlowsPoller(intervalMs = 60_000): void {
  if (_watchInterval || _bootTimeout) return; // already running
  // #375 — report every cycle to the job monitor (state, heartbeat, failure alert)
  const run = () =>
    pollExchangeFlows()
      .then(() => reportJobRun('ExchangeFlowsPoller', true))
      .catch((err) => {
        reportJobRun('ExchangeFlowsPoller', false, err);
        logger.error('[ExchangeFlows] poll cycle error',
          err instanceof Error ? err : new Error(String(err)));
      });
  // Delay the first run so boot-time migrations/jobs settle first.
  _bootTimeout = setTimeout(() => {
    _bootTimeout = null;
    run();
  }, 30_000);
  _watchInterval = setInterval(run, intervalMs);
  logger.info(`[ExchangeFlows] poller started, interval=${intervalMs}ms`);
}

export function stopExchangeFlowsPoller(): void {
  if (_bootTimeout) {
    clearTimeout(_bootTimeout);
    _bootTimeout = null;
  }
  if (_watchInterval) {
    clearInterval(_watchInterval);
    _watchInterval = null;
  }
}
