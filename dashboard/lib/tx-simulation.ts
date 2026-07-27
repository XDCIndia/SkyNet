/**
 * Tx impact simulation attached to security alerts (issue #688).
 *
 * When a transaction-bearing security alert fires (today: rule_type
 * 'contract_event' from lib/contract-watches.ts), this service replays the
 * flagged transaction against the parent-block state and attaches a
 * balance-change / state-diff preview to the alert payload so operators can
 * judge severity directly in SkyNet instead of copying the hash into an
 * external tool (the Tenderly gap from the round-3 competitive analysis).
 *
 * Simulation strategy, best-first:
 *
 *   1. debug_traceCall with the prestate tracer in diff mode at the parent
 *      block — full per-account balance/nonce/code/storage diff. This is the
 *      rich path (Geth/erigon-style nodes).
 *   2. Plain eth_call at the parent block — execution outcome (success /
 *      revert reason) only, no state diff. Used when the node does not
 *      expose debug_* (many hosted XDC endpoints don't).
 *   3. 'unavailable' — transaction not found, state pruned (non-archive
 *      node), no RPC configured for the chain, or both calls failed. The
 *      degradation is persisted as a row with a clear status, never thrown.
 *
 * Latency budget: SIMULATION_TIMEOUT_MS (8 s) bounds the whole run. The
 * alert engine triggers simulation fire-and-forget AFTER delivery, so
 * simulation latency never delays alert delivery (acceptance criterion).
 *
 * Results live in skynet.alert_tx_simulations (migration 188) and are served
 * by /api/v1/alerts/[id]/simulations; the alert detail UI renders them.
 *
 * The pure helpers (diff parsing, summaries, tx-hash extraction) are DB-free
 * so they can be unit-tested; only the persistence functions at the bottom
 * touch pg. RPC output is hostile input — every field is validated before
 * use, same posture as lib/contract-watches.ts.
 */

import { query } from './db';
import { logger } from './logger';
import { jsonRpcCall, decodeRevertReason } from './security-drills';
import { rpcUrlForChain } from './contract-watches';
import { DEFAULT_CHAIN_ID } from './chains';

// ---------------------------------------------------------------------------
// Types + tuning
// ---------------------------------------------------------------------------

export const SIMULATION_STATUSES = ['completed', 'unavailable', 'failed'] as const;
export type SimulationStatus = (typeof SIMULATION_STATUSES)[number];

export const SIMULATION_METHODS = ['debug_traceCall', 'eth_call'] as const;
export type SimulationMethod = (typeof SIMULATION_METHODS)[number];

/**
 * Documented latency budget for one simulation. Enforced per-RPC-call by the
 * jsonRpcCall timeout (10 s) is too loose, so the runner wraps the whole
 * attempt in this budget and records the wall-clock duration on the row.
 * Alert delivery never waits on simulation (fire-and-forget).
 */
export const SIMULATION_TIMEOUT_MS = 8_000;

/** 0x + 64 hex chars. */
export const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;

/** One native-balance movement implied by the simulated execution. */
export interface BalanceChange {
  address: string;
  beforeWei: string;
  afterWei: string;
  /** afterWei - beforeWei, signed decimal string. */
  deltaWei: string;
}

/** One account-level state mutation (nonce, code, storage) from the diff. */
export interface StateDiffEntry {
  address: string;
  /** 'nonce' | 'code' | 'storage' */
  field: 'nonce' | 'code' | 'storage';
  before: string;
  after: string;
}

/** The machine-readable impact preview persisted in `result`. */
export interface TxImpactPreview {
  txHash: string;
  chainId: number;
  from: string | null;
  to: string | null;
  valueWei: string;
  /** Block the transaction was included in. */
  blockNumber: number | null;
  /** Block whose state the replay ran against (blockNumber - 1). */
  simulatedAtBlock: number | null;
  method: SimulationMethod;
  execution: 'success' | 'reverted';
  revertReason: string | null;
  balanceChanges: BalanceChange[];
  stateDiff: StateDiffEntry[];
}

export type SimulationOutcome =
  | { status: 'completed'; preview: TxImpactPreview; summary: string }
  | { status: 'unavailable'; error: string }
  | { status: 'failed'; error: string };

/** Row shape of skynet.alert_tx_simulations. */
export interface AlertTxSimulationRow {
  id: number;
  alert_id: number;
  tx_hash: string;
  chain_id: number;
  status: SimulationStatus;
  result: TxImpactPreview | Record<string, never>;
  summary: string;
  duration_ms: number | null;
  triggered_by: 'auto' | 'manual';
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface SimulateDeps {
  fetchImpl?: typeof fetch;
  rpcUrlForChain?: (chainId: number) => string | null;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Hex quantity → decimal string; null on malformed input. */
export function hexQuantityToDecimal(hex: unknown): string | null {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]+$/.test(hex)) return null;
  try {
    return BigInt(hex).toString(10);
  } catch {
    return null;
  }
}

/** Signed decimal difference of two decimal-string quantities. */
export function weiDelta(beforeWei: string, afterWei: string): string {
  try {
    return (BigInt(afterWei) - BigInt(beforeWei)).toString(10);
  } catch {
    return '0';
  }
}

/**
 * Parse a prestate-tracer diff-mode result ({ pre, post }) into balance
 * changes and account-level state diffs. Accounts present in only one side
 * (created/destroyed) are handled: the missing side is treated as zero.
 * Storage slots are collapsed to a per-account 'storage' entry carrying the
 * count of written slots — the full slot map would flood the JSONB column.
 */
export function parsePrestateDiff(trace: unknown): {
  balanceChanges: BalanceChange[];
  stateDiff: StateDiffEntry[];
} {
  const balanceChanges: BalanceChange[] = [];
  const stateDiff: StateDiffEntry[] = [];
  if (typeof trace !== 'object' || trace === null) return { balanceChanges, stateDiff };

  const { pre, post } = trace as { pre?: unknown; post?: unknown };
  if (typeof pre !== 'object' || pre === null || typeof post !== 'object' || post === null) {
    return { balanceChanges, stateDiff };
  }

  const accounts = new Set([...Object.keys(pre), ...Object.keys(post)]);
  for (const rawAddress of accounts) {
    const address = String(rawAddress).toLowerCase();
    const before = (pre as Record<string, any>)[rawAddress] ?? {};
    const after = (post as Record<string, any>)[rawAddress] ?? {};

    const beforeBal = hexQuantityToDecimal(before.balance) ?? '0';
    const afterBal = hexQuantityToDecimal(after.balance) ?? '0';
    if (beforeBal !== afterBal) {
      balanceChanges.push({
        address,
        beforeWei: beforeBal,
        afterWei: afterBal,
        deltaWei: weiDelta(beforeBal, afterBal),
      });
    }

    const beforeNonce = hexQuantityToDecimal(before.nonce) ?? '0';
    const afterNonce = hexQuantityToDecimal(after.nonce) ?? '0';
    if (beforeNonce !== afterNonce) {
      stateDiff.push({ address, field: 'nonce', before: beforeNonce, after: afterNonce });
    }

    const beforeCode = typeof before.code === 'string' ? before.code : '0x';
    const afterCode = typeof after.code === 'string' ? after.code : '0x';
    if (beforeCode !== afterCode) {
      stateDiff.push({ address, field: 'code', before: beforeCode, after: afterCode });
    }

    const beforeStorage = typeof before.storage === 'object' && before.storage !== null
      ? Object.keys(before.storage).length : 0;
    const afterStorage = typeof after.storage === 'object' && after.storage !== null
      ? Object.keys(after.storage).length : 0;
    if (beforeStorage !== afterStorage) {
      stateDiff.push({
        address,
        field: 'storage',
        before: `${beforeStorage} slot(s)`,
        after: `${afterStorage} slot(s)`,
      });
    }
  }

  return { balanceChanges, stateDiff };
}

const XDC_WEI = 10n ** 18n;

/** Format a signed wei decimal string as a short XDC-denominated label. */
export function formatWeiDelta(deltaWei: string): string {
  try {
    const delta = BigInt(deltaWei);
    if (delta === 0n) return '0 XDC';
    const sign = delta < 0n ? '-' : '+';
    const abs = delta < 0n ? -delta : delta;
    if (abs >= XDC_WEI / 1000n) {
      const whole = abs / XDC_WEI;
      const frac = (abs % XDC_WEI).toString().padStart(18, '0').slice(0, 4).replace(/0+$/, '');
      return `${sign}${whole}${frac ? `.${frac}` : ''} XDC`;
    }
    return `${sign}${abs} wei`;
  } catch {
    return `${deltaWei} wei`;
  }
}

/** One-line operator summary of a completed preview. */
export function summarizeImpact(preview: TxImpactPreview): string {
  const parts: string[] = [];
  if (preview.execution === 'reverted') {
    parts.push(`would revert${preview.revertReason ? ` (${preview.revertReason})` : ''}`);
  } else {
    parts.push('executes successfully');
  }

  const moves = preview.balanceChanges.filter((c) => c.deltaWei !== '0');
  if (moves.length > 0) {
    const rendered = moves
      .slice(0, 3)
      .map((c) => `${shortAddress(c.address)} ${formatWeiDelta(c.deltaWei)}`)
      .join(', ');
    parts.push(`balance moves: ${rendered}${moves.length > 3 ? `, +${moves.length - 3} more` : ''}`);
  } else {
    parts.push('no native balance moves');
  }

  if (preview.stateDiff.length > 0) {
    parts.push(`${preview.stateDiff.length} state change(s)`);
  }
  if (preview.method === 'eth_call') {
    parts.push('(outcome only — node lacks debug_traceCall)');
  }
  return parts.join('; ');
}

function shortAddress(address: string): string {
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

/**
 * Extract the first transaction hash from free text (an alert message).
 * fireContractEventAlert renders "(tx 0x…, log #N)" — this recovers it for
 * manual simulations when the caller does not pass a hash explicitly.
 */
export function extractTxHash(text: string | null | undefined): string | null {
  if (!text) return null;
  const match = text.match(/0x[0-9a-fA-F]{64}/);
  return match ? match[0].toLowerCase() : null;
}

// ---------------------------------------------------------------------------
// Simulation runner
// ---------------------------------------------------------------------------

interface FetchedTx {
  from: string | null;
  to: string | null;
  valueWei: string;
  data: string;
  gas: string | null;
  gasPrice: string | null;
  blockNumber: number | null;
}

function parseFetchedTx(raw: unknown): FetchedTx | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const tx = raw as Record<string, unknown>;
  const blockNumber = tx.blockNumber != null
    ? Number(BigInt(String(tx.blockNumber)))
    : null;
  return {
    from: typeof tx.from === 'string' ? tx.from.toLowerCase() : null,
    to: typeof tx.to === 'string' ? tx.to.toLowerCase() : null,
    valueWei: hexQuantityToDecimal(tx.value) ?? '0',
    data: typeof tx.input === 'string' ? tx.input : '0x',
    gas: typeof tx.gas === 'string' ? tx.gas : null,
    gasPrice: typeof tx.gasPrice === 'string' ? tx.gasPrice : null,
    blockNumber: blockNumber != null && Number.isSafeInteger(blockNumber) ? blockNumber : null,
  };
}

function toHexBlock(n: number): string {
  return `0x${n.toString(16)}`;
}

/**
 * Simulate the impact of an already-included transaction by replaying it
 * against its parent block's state. Never throws — every failure mode maps
 * to status 'unavailable' with a human-readable reason.
 */
export async function simulateTransactionImpact(
  txHash: string,
  opts: { chainId?: number } & SimulateDeps = {},
): Promise<SimulationOutcome> {
  const chainId = opts.chainId ?? DEFAULT_CHAIN_ID;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const urlForChain = opts.rpcUrlForChain ?? rpcUrlForChain;

  if (!TX_HASH_RE.test(txHash)) {
    return { status: 'unavailable', error: `invalid transaction hash: ${txHash.slice(0, 80)}` };
  }

  const rpcUrl = urlForChain(chainId);
  if (!rpcUrl) {
    return { status: 'unavailable', error: `no RPC configured for chain ${chainId}` };
  }

  const txRes = await jsonRpcCall(rpcUrl, 'eth_getTransactionByHash', [txHash], fetchImpl);
  if (!txRes.ok) {
    return { status: 'unavailable', error: `eth_getTransactionByHash failed: ${txRes.error ?? txRes.rpcError?.message ?? 'unknown'}` };
  }
  const tx = parseFetchedTx(txRes.result);
  if (!tx) {
    return { status: 'unavailable', error: 'transaction not found on the configured RPC' };
  }
  if (tx.blockNumber == null || tx.blockNumber <= 0) {
    return { status: 'unavailable', error: 'transaction is pending or has an invalid block number' };
  }

  const parentBlock = tx.blockNumber - 1;
  const callObj: Record<string, unknown> = {
    from: tx.from ?? undefined,
    to: tx.to ?? undefined,
    data: tx.data,
    value: tx.valueWei !== '0' ? `0x${BigInt(tx.valueWei).toString(16)}` : '0x0',
    gas: tx.gas ?? undefined,
    gasPrice: tx.gasPrice ?? undefined,
  };

  const base: Omit<TxImpactPreview, 'method' | 'execution' | 'revertReason' | 'balanceChanges' | 'stateDiff'> = {
    txHash: txHash.toLowerCase(),
    chainId,
    from: tx.from,
    to: tx.to,
    valueWei: tx.valueWei,
    blockNumber: tx.blockNumber,
    simulatedAtBlock: parentBlock,
  };

  // Rich path: prestate tracer diff at the parent block.
  const trace = await jsonRpcCall(
    rpcUrl,
    'debug_traceCall',
    [callObj, toHexBlock(parentBlock), { tracer: 'prestateTracer', tracerConfig: { diffMode: true } }],
    fetchImpl,
  );
  if (trace.ok) {
    const { balanceChanges, stateDiff } = parsePrestateDiff(trace.result);
    const preview: TxImpactPreview = {
      ...base,
      method: 'debug_traceCall',
      execution: 'success',
      revertReason: null,
      balanceChanges,
      stateDiff,
    };
    return { status: 'completed', preview, summary: summarizeImpact(preview) };
  }
  // A revert under the tracer still yields impact info (the EVM consumed gas
  // and may have moved value before reverting); report execution outcome.

  // Fallback: plain eth_call for the execution outcome only.
  const call = await jsonRpcCall(rpcUrl, 'eth_call', [callObj, toHexBlock(parentBlock)], fetchImpl);
  if (call.ok) {
    const preview: TxImpactPreview = {
      ...base,
      method: 'eth_call',
      execution: 'success',
      revertReason: null,
      balanceChanges: [],
      stateDiff: [],
    };
    return { status: 'completed', preview, summary: summarizeImpact(preview) };
  }
  if (call.rpcError) {
    // An RPC error from eth_call is a revert only when it carries revert
    // data or says so — infrastructure errors ("missing trie node",
    // rate limits) mean the state was unavailable, not that the tx reverts.
    const decoded = decodeRevertReason(call.rpcError.data);
    const looksLikeRevert = decoded != null || /revert/i.test(call.rpcError.message);
    if (looksLikeRevert) {
      const reason = decoded ?? call.rpcError.message;
      const preview: TxImpactPreview = {
        ...base,
        method: 'eth_call',
        execution: 'reverted',
        revertReason: reason.slice(0, 500),
        balanceChanges: [],
        stateDiff: [],
      };
      return { status: 'completed', preview, summary: summarizeImpact(preview) };
    }
  }

  return {
    status: 'unavailable',
    error:
      `state at block ${parentBlock} unavailable (pruned?) — ` +
      `debug_traceCall: ${trace.error ?? trace.rpcError?.message ?? 'failed'}; ` +
      `eth_call: ${call.error ?? 'failed'}`,
  };
}

// ---------------------------------------------------------------------------
// DB-backed operations
// ---------------------------------------------------------------------------

const SIMULATION_COLUMNS = `
  id, alert_id, tx_hash, chain_id, status, result, summary, duration_ms,
  triggered_by, error, created_at, updated_at
`;

/**
 * Run a simulation and persist the outcome attached to the alert. Completed
 * and unavailable runs both produce a row — a silent gap would look like the
 * simulation never ran. Throws only when the alert does not exist.
 */
export async function simulateAndPersistAlertTx(
  alertId: number,
  txHash: string,
  opts: { chainId?: number; triggeredBy?: 'auto' | 'manual' } & SimulateDeps = {},
): Promise<AlertTxSimulationRow> {
  const alert = await query<{ id: number }>(
    `SELECT id FROM skynet.alerts WHERE id = $1`,
    [alertId],
  );
  if (!alert.rows[0]) throw new Error(`alert ${alertId} not found`);

  const chainId = opts.chainId ?? DEFAULT_CHAIN_ID;
  const triggeredBy = opts.triggeredBy ?? 'manual';

  const startedAt = Date.now();
  let outcome: SimulationOutcome;
  try {
    const work = simulateTransactionImpact(txHash, opts);
    const budget = new Promise<SimulationOutcome>((resolve) =>
      setTimeout(
        () => resolve({ status: 'unavailable', error: `simulation exceeded the ${SIMULATION_TIMEOUT_MS}ms budget` }),
        SIMULATION_TIMEOUT_MS,
      ),
    );
    outcome = await Promise.race([work, budget]);
  } catch (err) {
    outcome = { status: 'failed', error: err instanceof Error ? err.message : String(err) };
  }
  const durationMs = Date.now() - startedAt;

  try {
    const result = await query<AlertTxSimulationRow>(
      `INSERT INTO skynet.alert_tx_simulations
         (alert_id, tx_hash, chain_id, status, result, summary, duration_ms, triggered_by, error)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING ${SIMULATION_COLUMNS}`,
      [
        alertId,
        txHash.toLowerCase(),
        chainId,
        outcome.status,
        outcome.status === 'completed' ? JSON.stringify(outcome.preview) : '{}',
        outcome.status === 'completed' ? outcome.summary : '',
        durationMs,
        triggeredBy,
        outcome.status === 'completed' ? null : outcome.error,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('failed to store simulation');
    return row;
  } catch (err) {
    // The outcome was computed — only persistence failed (e.g. migration 188
    // not applied). Surface that as the error so callers/log readers can tell
    // a simulation failure apart from a storage failure.
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`simulation ${outcome.status} but persistence failed: ${message}`);
  }
}

/** List simulations for an alert, newest first. */
export async function listAlertTxSimulations(alertId: number): Promise<AlertTxSimulationRow[]> {
  const result = await query<AlertTxSimulationRow>(
    `SELECT ${SIMULATION_COLUMNS}
       FROM skynet.alert_tx_simulations
      WHERE alert_id = $1
      ORDER BY created_at DESC, id DESC`,
    [alertId],
  );
  return result.rows;
}

async function hasSimulation(alertId: number, txHash: string): Promise<boolean> {
  const result = await query(
    `SELECT 1 FROM skynet.alert_tx_simulations
      WHERE alert_id = $1 AND tx_hash = $2 LIMIT 1`,
    [alertId, txHash.toLowerCase()],
  );
  return result.rows.length > 0;
}

/**
 * Auto-simulation trigger for newly-fired transaction-bearing alerts (#688).
 * One simulation per (alert, txHash); the manual API path allows re-runs.
 * Best-effort: any failure — migration 188 not applied, RPC down, invalid
 * hash — is logged and swallowed so simulation can never break alert
 * delivery.
 */
export async function tryAutoSimulateAlertTx(
  alertId: number,
  txHash: string,
  chainId?: number,
): Promise<void> {
  try {
    if (!TX_HASH_RE.test(txHash)) return;
    if (await hasSimulation(alertId, txHash)) return;
    const row = await simulateAndPersistAlertTx(alertId, txHash, {
      chainId,
      triggeredBy: 'auto',
    });
    logger.info('[TxSimulation] alert tx simulated', {
      alertId,
      simulationId: row.id,
      status: row.status,
      durationMs: row.duration_ms,
    });
    if (row.duration_ms != null && row.duration_ms > SIMULATION_TIMEOUT_MS) {
      logger.warn('[TxSimulation] simulation exceeded latency budget', {
        alertId,
        durationMs: row.duration_ms,
        budgetMs: SIMULATION_TIMEOUT_MS,
      });
    }
  } catch (err) {
    logger.warn('[TxSimulation] auto-simulation failed (non-fatal)', {
      alertId,
      txHash,
      error: String(err),
    });
  }
}
