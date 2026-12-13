/**
 * Issue #505: Contract/event-level alerting (Tenderly-style).
 *
 * Watches live in skynet.contract_watches (migration 119). This poller runs
 * every 60 s as a background job and, per active watch, scans
 * eth_getLogs(address, topics=[topic0]) over (last_checked_block, chain_tip].
 * Each matching log fires one 'contract_event' alert via the canonical alert
 * engine (fireContractEventAlert in lib/alert-engine.ts).
 *
 * Degradation contract: the upstream XDC RPC is known to 502/403, so NO RPC
 * or DB failure may crash the job or the process. A failed watch is marked
 * errored (last_error + consecutive_failures) and its cursor is left alone so
 * the next cycle retries the same range; the watch recovers automatically on
 * the first successful poll. All node-reported strings (txHash, block
 * numbers) are validated before use — RPC output is hostile input.
 */

import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { reportJobRun } from './job-monitor';
import { env } from './env';
import { dynamicRpcUrl, getChainConfig } from './chains';
import { parseHexBlockNumber } from './rpc-probes';
/** Alert severity levels (duplicated from lib/alert-engine.ts to keep this module free of alert-engine runtime imports). */
type AlertSeverity = 'critical' | 'warning' | 'info';

/** Shape passed to the alert firing callback (mirrors lib/alert-engine.ts). */
interface ContractEventAlertInput {
  watchId: number | string;
  label: string;
  address: string;
  eventSignature: string | null;
  severity: AlertSeverity;
  /** Sanitised by the caller — treated as hostile RPC output here. */
  txHash: string;
  logIndex: number;
  blockNumber: number;
}

// ─────────────────────────────────────────────────────────────
// Types + tuning
// ─────────────────────────────────────────────────────────────

export interface ContractWatch {
  id: number;
  address: string;
  topic0: string;
  eventSignature: string | null;
  label: string;
  chainId: number;
  severity: AlertSeverity;
  isActive: boolean;
  lastCheckedBlock: number | null;
  lastMatchAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  createdAt: string;
  updatedAt: string;
}

export interface WatchPollSummary {
  activeWatches: number;
  logsMatched: number;
  alertsFired: number;
  /** Watches left in errored state this run. */
  errored: number;
  /** True when the contract_watches table is missing (migration not applied). */
  tableMissing: boolean;
}

/** Don't scan the tip: 2 confirmations (~4 s on XDC) against reorgs. */
const CONFIRMATIONS = 2;
/** First poll of a new watch backfills only this many blocks. */
const INITIAL_BACKFILL_BLOCKS = 100;
/** Bound one eth_getLogs range so a long outage doesn't produce a huge scan. */
export const MAX_BLOCKS_PER_POLL = 1000;

const RPC_TIMEOUT_MS = 10_000;
const HEX_32_BYTES = /^0x[0-9a-fA-F]{64}$/;

// ─────────────────────────────────────────────────────────────
// Row mapping (SELECT-list order must match)
// ─────────────────────────────────────────────────────────────

export const WATCH_COLUMNS = `
  id, address, topic0, event_signature, label, chain_id, severity,
  is_active, last_checked_block, last_match_at, last_error,
  consecutive_failures, created_at, updated_at
`;

export function rowToWatch(r: any): ContractWatch {
  return {
    id: Number(r.id),
    address: String(r.address),
    topic0: String(r.topic0).toLowerCase(),
    eventSignature: r.event_signature ?? null,
    label: String(r.label),
    chainId: Number(r.chain_id),
    severity: (r.severity || 'warning') as AlertSeverity,
    isActive: Boolean(r.is_active),
    lastCheckedBlock:
      r.last_checked_block != null ? Number(r.last_checked_block) : null,
    lastMatchAt: r.last_match_at ?? null,
    lastError: r.last_error ?? null,
    consecutiveFailures: Number(r.consecutive_failures ?? 0),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/**
 * RPC endpoint for a chain id, resolved through the chain registry (#495);
 * null = chain has no env-configured endpoint (watch marked errored).
 *
 * There is no hardcoded chain allowlist: any chain whose registry entry
 * names an RPC env var (and that var is set) resolves — adding support for
 * a new chain is a registry entry plus an env var, not a code change.
 */
export function rpcUrlForChain(chainId: number): string | null {
  const { rpcEnvKey, referenceRpcUrl } = getChainConfig(chainId);
  // #1327: env var wins; a chain with a declared referenceRpcUrl falls back to it when unset;
  // QNet chains fall back to the gateway https://rpc.xone.sh/<id>.
  const configured = rpcEnvKey ? (env as unknown as Record<string, string | undefined>)[rpcEnvKey] || referenceRpcUrl : undefined;
  return configured || dynamicRpcUrl(chainId);
}

// ─────────────────────────────────────────────────────────────
// JSON-RPC helper — never throws
// ─────────────────────────────────────────────────────────────

function sanitizeError(err: unknown, maxLen = 300): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, maxLen);
}

export interface RpcOutcome {
  ok: boolean;
  result?: unknown;
  error?: string;
}

// Exported for reuse by the bridge-invariant poller (#747) — same timeout,
// same never-throws contract.
export async function jsonRpcCall(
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
type FireFn = (input: ContractEventAlertInput) => Promise<number | null>;

export interface PollDeps {
  queryFn?: QueryFn;
  fetchImpl?: typeof fetch;
  fireFn: FireFn;
  rpcUrlForChain?: (chainId: number) => string | null;
}

async function markErrored(
  queryFn: QueryFn,
  watch: ContractWatch,
  message: string
): Promise<void> {
  await queryFn(
    `UPDATE skynet.contract_watches
        SET last_error = $2,
            consecutive_failures = consecutive_failures + 1,
            updated_at = NOW()
      WHERE id = $1`,
    [watch.id, message.slice(0, 500)]
  );
  logger.warn('[ContractWatches] watch errored', {
    watchId: watch.id,
    label: watch.label,
    error: message.slice(0, 200),
  });
}

/**
 * One poll cycle over all active watches. Never throws.
 * Deps are injectable for tests; production uses lib/db + global fetch.
 */
export async function pollContractWatches(deps: PollDeps): Promise<WatchPollSummary> {
  const queryFn: QueryFn = deps.queryFn ?? query;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const fireFn: FireFn = deps.fireFn;
  const urlForChain = deps.rpcUrlForChain ?? rpcUrlForChain;

  const summary: WatchPollSummary = {
    activeWatches: 0,
    logsMatched: 0,
    alertsFired: 0,
    errored: 0,
    tableMissing: false,
  };

  let watches: ContractWatch[];
  try {
    const res = await queryFn(
      `SELECT ${WATCH_COLUMNS} FROM skynet.contract_watches WHERE is_active ORDER BY id`
    );
    watches = res.rows.map(rowToWatch);
  } catch (err: any) {
    if (err?.message?.includes('does not exist')) {
      // Migration 119 not applied yet — idle quietly, this is expected pre-deploy.
      summary.tableMissing = true;
      return summary;
    }
    logger.error('[ContractWatches] failed to load watches',
      err instanceof Error ? err : new Error(String(err)));
    return summary;
  }

  summary.activeWatches = watches.length;
  if (watches.length === 0) return summary;

  // One chain-tip lookup per chain, shared by that chain's watches.
  const chainTips = new Map<number, number | null>();
  for (const watch of watches) {
    if (chainTips.has(watch.chainId)) continue;
    const rpcUrl = urlForChain(watch.chainId);
    if (!rpcUrl) {
      chainTips.set(watch.chainId, null);
      continue;
    }
    const tip = await jsonRpcCall(rpcUrl, 'eth_blockNumber', [], fetchImpl);
    if (!tip.ok) {
      logger.warn('[ContractWatches] eth_blockNumber failed', {
        chainId: watch.chainId,
        error: tip.error,
      });
      chainTips.set(watch.chainId, null);
      continue;
    }
    chainTips.set(watch.chainId, parseHexBlockNumber(tip.result));
  }

  for (const watch of watches) {
    try {
      const rpcUrl = urlForChain(watch.chainId);
      if (!rpcUrl) {
        summary.errored++;
        await markErrored(queryFn, watch, `unsupported chain_id ${watch.chainId}`);
        continue;
      }

      const tip = chainTips.get(watch.chainId);
      if (tip == null) {
        summary.errored++;
        await markErrored(queryFn, watch, 'eth_blockNumber failed (RPC unreachable)');
        continue;
      }

      const latest = tip - CONFIRMATIONS;
      if (latest < 0) continue; // chain too young — nothing to scan

      const fromBlock =
        watch.lastCheckedBlock != null
          ? watch.lastCheckedBlock + 1
          : Math.max(0, latest - INITIAL_BACKFILL_BLOCKS + 1);

      if (fromBlock > latest) {
        // Up to date — clear any previous errored state.
        if (watch.lastError != null || watch.consecutiveFailures > 0) {
          await queryFn(
            `UPDATE skynet.contract_watches
                SET last_error = NULL, consecutive_failures = 0, updated_at = NOW()
              WHERE id = $1`,
            [watch.id]
          );
        }
        continue;
      }

      const toBlock = Math.min(latest, fromBlock + MAX_BLOCKS_PER_POLL - 1);

      const logsResult = await jsonRpcCall(
        rpcUrl,
        'eth_getLogs',
        [
          {
            address: watch.address,
            fromBlock: `0x${fromBlock.toString(16)}`,
            toBlock: `0x${toBlock.toString(16)}`,
            topics: [watch.topic0],
          },
        ],
        fetchImpl
      );

      if (!logsResult.ok) {
        summary.errored++;
        await markErrored(queryFn, watch, `eth_getLogs failed: ${logsResult.error}`);
        continue;
      }

      const logs = Array.isArray(logsResult.result) ? logsResult.result : [];
      let matched = 0;

      for (const log of logs) {
        if (!log || typeof log !== 'object') continue;
        // RPC output is hostile: validate before it reaches an alert message.
        const txHash =
          typeof log.transactionHash === 'string' && HEX_32_BYTES.test(log.transactionHash)
            ? log.transactionHash
            : 'unknown';
        const logIndex = parseHexBlockNumber(log.logIndex) ?? 0;
        const blockNumber = parseHexBlockNumber(log.blockNumber) ?? toBlock;

        matched++;
        summary.logsMatched++;
        try {
          const alertId = await fireFn({
            watchId: watch.id,
            label: watch.label,
            address: watch.address,
            eventSignature: watch.eventSignature,
            severity: watch.severity,
            txHash,
            logIndex,
            blockNumber,
          });
          if (alertId != null) summary.alertsFired++;
        } catch (err: any) {
          // A delivery/insert failure for one log must not lose the rest.
          logger.error('[ContractWatches] failed to fire alert',
            err instanceof Error ? err : new Error(String(err)),
            { watchId: watch.id });
        }
      }

      // Advance the cursor only on success; clears the errored state.
      await queryFn(
        `UPDATE skynet.contract_watches
            SET last_checked_block = $2,
                last_match_at = CASE WHEN $3::int > 0 THEN NOW() ELSE last_match_at END,
                last_error = NULL,
                consecutive_failures = 0,
                updated_at = NOW()
          WHERE id = $1`,
        [watch.id, toBlock, matched]
      );
    } catch (err: any) {
      // Per-watch isolation: a bad row/DB hiccup must not kill the cycle.
      summary.errored++;
      logger.error('[ContractWatches] poll failed for watch',
        err instanceof Error ? err : new Error(String(err)),
        { watchId: watch.id });
      await markErrored(queryFn, watch, sanitizeError(err)).catch(() => {});
    }
  }

  return summary;
}

// ─────────────────────────────────────────────────────────────
// Scheduler — 60 s background job (services/background-jobs.ts)
// ─────────────────────────────────────────────────────────────

let _watchInterval: NodeJS.Timeout | null = null;
let _bootTimeout: NodeJS.Timeout | null = null;

export function startContractWatchPoller(
  intervalMs = 60_000,
  fireFn: FireFn
): void {
  if (_watchInterval || _bootTimeout) return; // already running
  // #375 — report every cycle to the job monitor (state, heartbeat, failure alert)
  const run = () =>
    pollContractWatches({ fireFn })
      .then(() => reportJobRun('ContractWatchPoller', true))
      .catch((err) => {
        reportJobRun('ContractWatchPoller', false, err);
        logger.error('[ContractWatches] poll cycle error',
          err instanceof Error ? err : new Error(String(err)));
      });
  // Delay the first run so boot-time migrations/jobs settle first.
  _bootTimeout = setTimeout(() => {
    _bootTimeout = null;
    run();
  }, 30_000);
  _watchInterval = setInterval(run, intervalMs);
  logger.info(`[ContractWatches] poller started, interval=${intervalMs}ms`);
}

export function stopContractWatchPoller(): void {
  if (_bootTimeout) {
    clearTimeout(_bootTimeout);
    _bootTimeout = null;
  }
  if (_watchInterval) {
    clearInterval(_watchInterval);
    _watchInterval = null;
  }
}
