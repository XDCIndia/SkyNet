/**
 * Issue #758: Treasury watch + multisig config-drift monitor for
 * foundation/ecosystem wallets.
 *
 * Wallets live in skynet.treasury_wallets (migration 163). This poller runs
 * every 60 s as a background job and, per active wallet:
 *
 *   1. Balance / large-outflow tracking — eth_getBalance is compared against
 *      the stored balance; a drop at/above outflow_threshold_wei (0 =
 *      outflow alerting disabled) fires one 'treasury_outflow' alert via the
 *      canonical alert engine (fireTreasuryOutflowAlert in
 *      lib/alert-engine.ts). To attribute a destination, the block range
 *      (last_checked_block, chain_tip] is scanned for direct transfers from
 *      the wallet; Safe-executed internal transfers cannot be attributed
 *      this way and report destination 'unknown'.
 *
 *   2. Safe config-drift detection — for wallet_type 'safe', the current
 *      config is read via eth_call: getOwners(), getThreshold() (required),
 *      getModulesPaginated(SENTINEL, 50) and getGuard() (optional — absent
 *      on older Safe versions; a failed optional call marks the field
 *      unknown and excludes it from drift comparison). The first successful
 *      read stores a baseline without alerting; afterwards any owner-set,
 *      threshold, module or guard change fires one 'treasury_config_drift'
 *      alert describing old vs new config. The latest snapshot is persisted
 *      on the row for the treasury panel (/api/v1/treasury).
 *
 * Degradation contract: the upstream XDC RPC is known to 502/403, so NO RPC
 * or DB failure may crash the job or the process. A failed wallet is marked
 * errored (last_error + consecutive_failures) and its state is left alone so
 * the next cycle retries; the wallet recovers automatically on the first
 * successful poll. All node-reported strings (tx hashes, addresses, block
 * numbers) are validated before use — RPC output is hostile input.
 */

import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { reportJobRun } from './job-monitor';
import { keccak256Hex } from './keccak256';
import { parseHexBlockNumber } from './rpc-probes';
import { rpcUrlForChain } from './contract-watches';
import {
  fireTreasuryConfigDriftAlert,
  fireTreasuryOutflowAlert,
  type AlertSeverity,
  type TreasuryConfigDriftAlertInput,
  type TreasuryOutflowAlertInput,
} from './alert-engine';

// ─────────────────────────────────────────────────────────────
// Safe ABI — selectors derived at load time from the pinned keccak256
// implementation (lib/keccak256.ts), never hardcoded.
// ─────────────────────────────────────────────────────────────

/** 4-byte function selector for an ABI function signature. */
export function functionSelector(signature: string): string {
  return `0x${keccak256Hex(new TextEncoder().encode(signature)).slice(0, 8)}`;
}

export const SAFE_GET_OWNERS_SELECTOR = functionSelector('getOwners()');
export const SAFE_GET_THRESHOLD_SELECTOR = functionSelector('getThreshold()');
export const SAFE_GET_MODULES_PAGINATED_SELECTOR = functionSelector(
  'getModulesPaginated(address,uint256)'
);
export const SAFE_GET_GUARD_SELECTOR = functionSelector('getGuard()');

/** Safe module linked-list sentinel address. */
const SENTINEL = '0x0000000000000000000000000000000000000001';
/** Page size for getModulesPaginated — far above any sane module count. */
const MODULE_PAGE_SIZE = 50;

// ─────────────────────────────────────────────────────────────
// Types + tuning
// ─────────────────────────────────────────────────────────────

export type TreasuryWalletType = 'safe' | 'eoa';

export interface TreasuryWallet {
  id: number;
  address: string;
  label: string;
  chainId: number;
  walletType: TreasuryWalletType;
  /** Decimal wei string; '0' disables outflow alerting. */
  outflowThresholdWei: string;
  severity: AlertSeverity;
  isActive: boolean;
  /** Decimal wei string; null until the first successful poll. */
  lastBalanceWei: string | null;
  lastBalanceAt: string | null;
  /** Latest Safe config snapshot; null fields = not observed yet/unknown. */
  owners: string[] | null;
  threshold: number | null;
  modules: string[] | null;
  guard: string | null;
  lastConfigChangeAt: string | null;
  lastCheckedBlock: number | null;
  lastError: string | null;
  consecutiveFailures: number;
  createdAt: string;
  updatedAt: string;
}

/** Observed Safe config; a null field means "unknown" (call unsupported). */
export interface SafeConfigSnapshot {
  owners: string[] | null;
  threshold: number | null;
  modules: string[] | null;
  guard: string | null;
}

export interface TreasuryPollSummary {
  activeWallets: number;
  balancesUpdated: number;
  configDrifts: number;
  outflows: number;
  alertsFired: number;
  /** Wallets left in errored state this run. */
  errored: number;
  /** True when the treasury_wallets table is missing (migration not applied). */
  tableMissing: boolean;
}

const RPC_TIMEOUT_MS = 10_000;
/** Bound the destination-attribution block scan so a long outage doesn't
 *  produce a huge scan. */
export const MAX_BLOCKS_PER_OUTFLOW_SCAN = 200;

const HEX_32_BYTES = /^0x[0-9a-fA-F]{64}$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

// ─────────────────────────────────────────────────────────────
// Row mapping (SELECT-list order must match)
// ─────────────────────────────────────────────────────────────

export const TREASURY_WALLET_COLUMNS = `
  id, address, label, chain_id, wallet_type, outflow_threshold_wei, severity,
  is_active, last_balance_wei, last_balance_at, owners, threshold, modules,
  guard, last_config_change_at, last_checked_block, last_error,
  consecutive_failures, created_at, updated_at
`;

function jsonbArray(value: unknown): string[] | null {
  if (value == null) return null;
  const arr = typeof value === 'string' ? JSON.parse(value) : value;
  if (!Array.isArray(arr)) return null;
  return arr.map((v) => String(v).toLowerCase());
}

export function rowToWallet(r: any): TreasuryWallet {
  return {
    id: Number(r.id),
    address: String(r.address).toLowerCase(),
    label: String(r.label),
    chainId: Number(r.chain_id),
    walletType: (r.wallet_type === 'eoa' ? 'eoa' : 'safe') as TreasuryWalletType,
    outflowThresholdWei: r.outflow_threshold_wei != null ? String(r.outflow_threshold_wei) : '0',
    severity: (r.severity || 'critical') as AlertSeverity,
    isActive: Boolean(r.is_active),
    lastBalanceWei: r.last_balance_wei != null ? String(r.last_balance_wei) : null,
    lastBalanceAt: r.last_balance_at ?? null,
    owners: jsonbArray(r.owners),
    threshold: r.threshold != null ? Number(r.threshold) : null,
    modules: jsonbArray(r.modules),
    guard: r.guard != null ? String(r.guard).toLowerCase() : null,
    lastConfigChangeAt: r.last_config_change_at ?? null,
    lastCheckedBlock:
      r.last_checked_block != null ? Number(r.last_checked_block) : null,
    lastError: r.last_error ?? null,
    consecutiveFailures: Number(r.consecutive_failures ?? 0),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

// ─────────────────────────────────────────────────────────────
// ABI decoding (view-call results; hostile input — validate shapes)
// ─────────────────────────────────────────────────────────────

/** Left-pad a bigint/hex-word to a 32-byte calldata word. */
function toWord(hexNoPrefix: string): string {
  return hexNoPrefix.replace(/^0x/, '').padStart(64, '0');
}

/** Decode a single-word uint256 eth_call result; null on malformed input. */
export function decodeUint256Word(result: unknown): number | null {
  if (typeof result !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(result)) return null;
  const n = BigInt(result);
  return n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : null;
}

/** Decode a single-word address eth_call result; null on malformed input. */
export function decodeAddressWord(result: unknown): string | null {
  if (typeof result !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(result)) return null;
  const addr = `0x${result.slice(-40)}`.toLowerCase();
  return EVM_ADDRESS.test(addr) ? addr : null;
}

/**
 * Decode an ABI `address[]` payload given the full eth_call result and the
 * word index at which the array's data offset is stored. Returns null on
 * malformed input; caps the decoded length defensively.
 */
export function decodeAddressArray(result: unknown, offsetWordIndex = 0): string[] | null {
  if (typeof result !== 'string' || !/^0x([0-9a-fA-F]{64})+$/.test(result)) return null;
  const words = result.slice(2).match(/.{64}/g);
  if (!words || words.length <= offsetWordIndex) return null;
  const arrayOffset = Number(BigInt(`0x${words[offsetWordIndex]!}`)) / 32;
  if (!Number.isSafeInteger(arrayOffset) || arrayOffset >= words.length) return null;
  const length = Number(BigInt(`0x${words[arrayOffset]!}`));
  if (!Number.isSafeInteger(length) || length > 1000) return null;
  if (words.length < arrayOffset + 1 + length) return null;
  const out: string[] = [];
  for (let i = 0; i < length; i++) {
    const addr = decodeAddressWord(`0x${words[arrayOffset + 1 + i]!}`);
    if (addr == null) return null;
    out.push(addr);
  }
  return out;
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

/** eth_call a Safe view function; ok:false covers reverts and RPC errors. */
async function safeCall(
  rpcUrl: string,
  address: string,
  data: string,
  fetchImpl: typeof fetch
): Promise<RpcOutcome> {
  return jsonRpcCall(
    rpcUrl,
    'eth_call',
    [{ to: address, data }, 'latest'],
    fetchImpl
  );
}

/**
 * Read the current Safe config. owners/threshold are required — if either
 * fails the whole read fails (the wallet is probably not a Safe, or the RPC
 * is down). modules/guard are optional (unsupported on older Safe versions):
 * a failed optional call leaves the field null = "unknown", and unknown
 * fields are excluded from drift comparison.
 */
export async function fetchSafeConfig(
  rpcUrl: string,
  address: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ ok: true; config: SafeConfigSnapshot } | { ok: false; error: string }> {
  const ownersRes = await safeCall(rpcUrl, address, SAFE_GET_OWNERS_SELECTOR, fetchImpl);
  if (!ownersRes.ok) return { ok: false, error: `getOwners failed: ${ownersRes.error}` };
  const owners = decodeAddressArray(ownersRes.result, 0);
  if (owners == null) return { ok: false, error: 'getOwners returned malformed data' };

  const thresholdRes = await safeCall(rpcUrl, address, SAFE_GET_THRESHOLD_SELECTOR, fetchImpl);
  if (!thresholdRes.ok) return { ok: false, error: `getThreshold failed: ${thresholdRes.error}` };
  const threshold = decodeUint256Word(thresholdRes.result);
  if (threshold == null) return { ok: false, error: 'getThreshold returned malformed data' };

  const modulesRes = await safeCall(
    rpcUrl,
    address,
    SAFE_GET_MODULES_PAGINATED_SELECTOR + toWord(SENTINEL) + toWord(MODULE_PAGE_SIZE.toString(16)),
    fetchImpl
  );
  const modules = modulesRes.ok ? decodeAddressArray(modulesRes.result, 0) : null;

  const guardRes = await safeCall(rpcUrl, address, SAFE_GET_GUARD_SELECTOR, fetchImpl);
  const guard = guardRes.ok ? decodeAddressWord(guardRes.result) : null;

  return { ok: true, config: { owners, threshold, modules, guard } };
}

// ─────────────────────────────────────────────────────────────
// Config-drift comparison
// ─────────────────────────────────────────────────────────────

function sortedSet(list: string[]): string[] {
  return [...list].map((a) => a.toLowerCase()).sort();
}

function sameSet(a: string[], b: string[]): boolean {
  const sa = sortedSet(a);
  const sb = sortedSet(b);
  return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

function formatGuard(guard: string | null): string {
  if (guard == null || guard === ZERO_ADDRESS) return 'none';
  return guard;
}

/**
 * Human-readable old → new descriptions for each changed config field.
 * Fields that are unknown (null) on either side are skipped — a wallet
 * upgrade/downgrade of the Safe version must not page a false drift.
 */
export function diffSafeConfig(
  prev: SafeConfigSnapshot,
  next: SafeConfigSnapshot
): string[] {
  const changes: string[] = [];

  if (prev.owners != null && next.owners != null && !sameSet(prev.owners, next.owners)) {
    const removed = prev.owners.filter((o) => !next.owners!.includes(o.toLowerCase()));
    const added = next.owners.filter((o) => !prev.owners!.includes(o.toLowerCase()));
    changes.push(
      `owners changed (${prev.owners.length} → ${next.owners.length}` +
        `${removed.length ? `, removed: ${removed.join(', ')}` : ''}` +
        `${added.length ? `, added: ${added.join(', ')}` : ''})`
    );
  }

  if (prev.threshold != null && next.threshold != null && prev.threshold !== next.threshold) {
    changes.push(`threshold changed (${prev.threshold} → ${next.threshold})`);
  }

  if (prev.modules != null && next.modules != null && !sameSet(prev.modules, next.modules)) {
    const removed = prev.modules.filter((m) => !next.modules!.includes(m.toLowerCase()));
    const added = next.modules.filter((m) => !prev.modules!.includes(m.toLowerCase()));
    changes.push(
      `modules changed (${prev.modules.length} → ${next.modules.length}` +
        `${removed.length ? `, removed: ${removed.join(', ')}` : ''}` +
        `${added.length ? `, added: ${added.join(', ')}` : ''})`
    );
  }

  const prevGuard = prev.guard ?? null;
  const nextGuard = next.guard ?? null;
  if (
    prev.guard != null &&
    next.guard != null &&
    prevGuard !== nextGuard
  ) {
    changes.push(`guard changed (${formatGuard(prevGuard)} → ${formatGuard(nextGuard)})`);
  }

  return changes;
}

// ─────────────────────────────────────────────────────────────
// Outflow destination attribution
// ─────────────────────────────────────────────────────────────

/**
 * Best-effort destination attribution for a detected outflow: scan
 * (fromBlock, toBlock] for direct transfers FROM the wallet and report the
 * `to` of the largest one. Safe-executed transfers are internal calls
 * (top-level sender is an owner/relayer EOA), so they are invisible here —
 * in that case 'unknown' is returned. Never throws.
 */
export async function findOutflowDestination(
  rpcUrl: string,
  walletAddress: string,
  fromBlock: number,
  toBlock: number,
  fetchImpl: typeof fetch = fetch
): Promise<string> {
  const from = Math.max(0, fromBlock);
  const to = Math.min(toBlock, from + MAX_BLOCKS_PER_OUTFLOW_SCAN - 1);
  if (to < from) return 'unknown';

  const wallet = walletAddress.toLowerCase();
  let best: { to: string; value: bigint } | null = null;

  for (let block = from; block <= to; block++) {
    const res = await jsonRpcCall(
      rpcUrl,
      'eth_getBlockByNumber',
      [`0x${block.toString(16)}`, true],
      fetchImpl
    );
    if (!res.ok) return 'unknown';
    const txs = (res.result as any)?.transactions;
    if (!Array.isArray(txs)) continue;
    for (const tx of txs) {
      if (!tx || typeof tx !== 'object') continue;
      // RPC output is hostile: validate shapes before comparing/formatting.
      if (typeof tx.from !== 'string' || tx.from.toLowerCase() !== wallet) continue;
      if (typeof tx.to !== 'string' || !EVM_ADDRESS.test(tx.to)) continue;
      if (typeof tx.value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(tx.value)) continue;
      const value = BigInt(tx.value);
      if (value <= 0n) continue;
      if (best == null || value > best.value) best = { to: tx.to.toLowerCase(), value };
    }
  }

  return best?.to ?? 'unknown';
}

// ─────────────────────────────────────────────────────────────
// Poller
// ─────────────────────────────────────────────────────────────

type QueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;
type FireDriftFn = (input: TreasuryConfigDriftAlertInput) => Promise<number | null>;
type FireOutflowFn = (input: TreasuryOutflowAlertInput) => Promise<number | null>;

export interface TreasuryPollDeps {
  queryFn?: QueryFn;
  fetchImpl?: typeof fetch;
  fireDriftFn?: FireDriftFn;
  fireOutflowFn?: FireOutflowFn;
  rpcUrlForChain?: (chainId: number) => string | null;
}

async function markErrored(
  queryFn: QueryFn,
  wallet: TreasuryWallet,
  message: string
): Promise<void> {
  await queryFn(
    `UPDATE skynet.treasury_wallets
        SET last_error = $2,
            consecutive_failures = consecutive_failures + 1,
            updated_at = NOW()
      WHERE id = $1`,
    [wallet.id, message.slice(0, 500)]
  );
  logger.warn('[TreasuryWatch] wallet errored', {
    walletId: wallet.id,
    label: wallet.label,
    error: message.slice(0, 200),
  });
}

/**
 * One poll cycle over all active wallets. Never throws.
 * Deps are injectable for tests; production uses lib/db + global fetch.
 */
export async function pollTreasuryWallets(
  deps: TreasuryPollDeps = {}
): Promise<TreasuryPollSummary> {
  const queryFn: QueryFn = deps.queryFn ?? query;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const fireDriftFn: FireDriftFn = deps.fireDriftFn ?? fireTreasuryConfigDriftAlert;
  const fireOutflowFn: FireOutflowFn = deps.fireOutflowFn ?? fireTreasuryOutflowAlert;
  const urlForChain = deps.rpcUrlForChain ?? rpcUrlForChain;

  const summary: TreasuryPollSummary = {
    activeWallets: 0,
    balancesUpdated: 0,
    configDrifts: 0,
    outflows: 0,
    alertsFired: 0,
    errored: 0,
    tableMissing: false,
  };

  let wallets: TreasuryWallet[];
  try {
    const res = await queryFn(
      `SELECT ${TREASURY_WALLET_COLUMNS} FROM skynet.treasury_wallets WHERE is_active ORDER BY id`
    );
    wallets = res.rows.map(rowToWallet);
  } catch (err: any) {
    if (err?.message?.includes('does not exist')) {
      // Migration 163 not applied yet — idle quietly, this is expected pre-deploy.
      summary.tableMissing = true;
      return summary;
    }
    logger.error('[TreasuryWatch] failed to load wallets',
      err instanceof Error ? err : new Error(String(err)));
    return summary;
  }

  summary.activeWallets = wallets.length;
  if (wallets.length === 0) return summary;

  // One chain-tip lookup per chain, shared by that chain's wallets.
  const chainTips = new Map<number, number | null>();
  for (const wallet of wallets) {
    if (chainTips.has(wallet.chainId)) continue;
    const rpcUrl = urlForChain(wallet.chainId);
    if (!rpcUrl) {
      chainTips.set(wallet.chainId, null);
      continue;
    }
    const tip = await jsonRpcCall(rpcUrl, 'eth_blockNumber', [], fetchImpl);
    if (!tip.ok) {
      logger.warn('[TreasuryWatch] eth_blockNumber failed', {
        chainId: wallet.chainId,
        error: tip.error,
      });
      chainTips.set(wallet.chainId, null);
      continue;
    }
    chainTips.set(wallet.chainId, parseHexBlockNumber(tip.result));
  }

  for (const wallet of wallets) {
    try {
      const rpcUrl = urlForChain(wallet.chainId);
      if (!rpcUrl) {
        summary.errored++;
        await markErrored(queryFn, wallet, `unsupported chain_id ${wallet.chainId}`);
        continue;
      }

      const tip = chainTips.get(wallet.chainId);
      if (tip == null) {
        summary.errored++;
        await markErrored(queryFn, wallet, 'eth_blockNumber failed (RPC unreachable)');
        continue;
      }

      // ── Balance / large-outflow tracking ──────────────────────────────
      const balanceRes = await jsonRpcCall(
        rpcUrl,
        'eth_getBalance',
        [wallet.address, 'latest'],
        fetchImpl
      );
      if (!balanceRes.ok || typeof balanceRes.result !== 'string' ||
          !/^0x[0-9a-fA-F]+$/.test(balanceRes.result)) {
        summary.errored++;
        await markErrored(
          queryFn,
          wallet,
          `eth_getBalance failed: ${balanceRes.ok ? 'malformed result' : balanceRes.error}`
        );
        continue;
      }
      const balanceWei = BigInt(balanceRes.result).toString(10);

      let outflowDestination: string | null = null;
      let outflowAmountWei: string | null = null;
      if (wallet.lastBalanceWei != null && wallet.outflowThresholdWei !== '0') {
        const drop = BigInt(wallet.lastBalanceWei) - BigInt(balanceWei);
        if (drop > 0n && drop >= BigInt(wallet.outflowThresholdWei)) {
          summary.outflows++;
          outflowAmountWei = drop.toString(10);
          outflowDestination = await findOutflowDestination(
            rpcUrl,
            wallet.address,
            wallet.lastCheckedBlock != null ? wallet.lastCheckedBlock + 1 : Math.max(0, tip - MAX_BLOCKS_PER_OUTFLOW_SCAN + 1),
            tip,
            fetchImpl
          );
          try {
            const alertId = await fireOutflowFn({
              walletId: wallet.id,
              label: wallet.label,
              address: wallet.address,
              chainId: wallet.chainId,
              amountWei: outflowAmountWei,
              destination: outflowDestination,
              previousBalanceWei: wallet.lastBalanceWei,
              newBalanceWei: balanceWei,
              severity: wallet.severity,
              blockNumber: tip,
            });
            if (alertId != null) summary.alertsFired++;
          } catch (err: any) {
            logger.error('[TreasuryWatch] failed to fire outflow alert',
              err instanceof Error ? err : new Error(String(err)),
              { walletId: wallet.id });
          }
        }
      }

      // ── Safe config-drift detection ───────────────────────────────────
      let configChanges: string[] = [];
      let config: SafeConfigSnapshot | null = null;
      if (wallet.walletType === 'safe') {
        const configRes = await fetchSafeConfig(rpcUrl, wallet.address, fetchImpl);
        if (!configRes.ok) {
          summary.errored++;
          await markErrored(queryFn, wallet, `Safe config read failed: ${configRes.error}`);
          continue;
        }
        config = configRes.config;

        const prev: SafeConfigSnapshot = {
          owners: wallet.owners,
          threshold: wallet.threshold,
          modules: wallet.modules,
          guard: wallet.guard,
        };
        const isBaseline = wallet.owners == null && wallet.threshold == null;
        if (!isBaseline) {
          configChanges = diffSafeConfig(prev, config);
          if (configChanges.length > 0) {
            summary.configDrifts++;
            try {
              const alertId = await fireDriftFn({
                walletId: wallet.id,
                label: wallet.label,
                address: wallet.address,
                chainId: wallet.chainId,
                changes: configChanges,
                severity: wallet.severity,
                blockNumber: tip,
              });
              if (alertId != null) summary.alertsFired++;
            } catch (err: any) {
              logger.error('[TreasuryWatch] failed to fire config-drift alert',
                err instanceof Error ? err : new Error(String(err)),
                { walletId: wallet.id });
            }
          }
        }
      }

      // ── Persist the new state; clears any errored state ───────────────
      if (config != null) {
        await queryFn(
          `UPDATE skynet.treasury_wallets
              SET last_balance_wei = $2,
                  last_balance_at = NOW(),
                  owners = $3::jsonb,
                  threshold = $4,
                  modules = $5::jsonb,
                  guard = $6,
                  last_config_change_at = CASE WHEN $7::int > 0 THEN NOW() ELSE last_config_change_at END,
                  last_checked_block = $8,
                  last_error = NULL,
                  consecutive_failures = 0,
                  updated_at = NOW()
            WHERE id = $1`,
          [
            wallet.id,
            balanceWei,
            config.owners != null ? JSON.stringify(config.owners) : null,
            config.threshold,
            config.modules != null ? JSON.stringify(config.modules) : null,
            config.guard,
            configChanges.length,
            tip,
          ]
        );
      } else {
        await queryFn(
          `UPDATE skynet.treasury_wallets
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
      summary.balancesUpdated++;
    } catch (err: any) {
      // Per-wallet isolation: a bad row/DB hiccup must not kill the cycle.
      summary.errored++;
      logger.error('[TreasuryWatch] poll failed for wallet',
        err instanceof Error ? err : new Error(String(err)),
        { walletId: wallet.id });
      await markErrored(queryFn, wallet, sanitizeError(err)).catch(() => {});
    }
  }

  return summary;
}

// ─────────────────────────────────────────────────────────────
// Scheduler — 60 s background job (services/background-jobs.ts)
// ─────────────────────────────────────────────────────────────

let _watchInterval: NodeJS.Timeout | null = null;
let _bootTimeout: NodeJS.Timeout | null = null;

export function startTreasuryWatchPoller(intervalMs = 60_000): void {
  if (_watchInterval || _bootTimeout) return; // already running
  // #375 — report every cycle to the job monitor (state, heartbeat, failure alert)
  const run = () =>
    pollTreasuryWallets()
      .then(() => reportJobRun('TreasuryWatchPoller', true))
      .catch((err) => {
        reportJobRun('TreasuryWatchPoller', false, err);
        logger.error('[TreasuryWatch] poll cycle error',
          err instanceof Error ? err : new Error(String(err)));
      });
  // Delay the first run so boot-time migrations/jobs settle first.
  _bootTimeout = setTimeout(() => {
    _bootTimeout = null;
    run();
  }, 30_000);
  _watchInterval = setInterval(run, intervalMs);
  logger.info(`[TreasuryWatch] poller started, interval=${intervalMs}ms`);
}

export function stopTreasuryWatchPoller(): void {
  if (_bootTimeout) {
    clearTimeout(_bootTimeout);
    _bootTimeout = null;
  }
  if (_watchInterval) {
    clearInterval(_watchInterval);
    _watchInterval = null;
  }
}
