/**
 * Issue #760: Stale-approval and signer-liveness alerts for watched
 * multisigs (Safes).
 *
 * Watches live in skynet.multisig_watches (migration 161). This poller runs
 * every 60 s as a background job and, per active watch:
 *
 *   1. Refreshes the owner set via eth_call getOwners() — each owner gets a
 *      row in skynet.multisig_signers (first_seen_at = discovery time, so a
 *      newly added watch never instantly pages on long-idle signers).
 *   2. Scans eth_getLogs(safe, topics=[ApproveHash, ExecutionSuccess,
 *      ExecutionFailure]) over (last_checked_block, chain_tip] — the same
 *      cursor semantics as the privileged-op poller (#745).
 *        - ApproveHash(bytes32,address) upserts the hash into
 *          skynet.multisig_queued_txs and bumps the approving signer's
 *          last_active_at (and clears its inactive_alerted_at — acting again
 *          re-arms the liveness alert).
 *        - ExecutionSuccess / ExecutionFailure close the queued row.
 *   3. Sweeps the open queue: a queued tx with first_seen_at older than
 *      stale_after_seconds and no execution fires one 'multisig_stale_tx'
 *      alert (stale_alerted_at dedups it) via the canonical alert engine
 *      (fireMultisigAlert in lib/alert-engine.ts).
 *   4. Sweeps the signer registry: a signer with no activity for
 *      signer_inactive_after_seconds fires one 'signer_inactive' alert
 *      (inactive_alerted_at dedups it).
 *
 * Note on data source: signatures collected off-chain (Safe Transaction
 * Service) never hit the chain until execution, so "queued" here means
 * queued *on-chain* — ApproveHash confirmations and hashes observed at
 * execution time. That is the subset visible without trusting an off-chain
 * service, and it covers the stale-approval case the issue targets.
 *
 * Degradation contract: identical to lib/privileged-ops.ts — the upstream
 * XDC RPC is known to 502/403, so NO RPC or DB failure may crash the job or
 * the process. A failed watch is marked errored (last_error +
 * consecutive_failures) and its cursor is left alone so the next cycle
 * retries the same range. All node-reported strings (topics, tx hashes) are
 * validated before use — RPC output is hostile input.
 */

import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { reportJobRun } from './job-monitor';
import { eventTopic0 } from './keccak256';
import { parseHexBlockNumber } from './rpc-probes';
import { rpcUrlForChain } from './contract-watches';
import {
  fireMultisigAlert,
  type AlertSeverity,
  type MultisigAlertInput,
} from './alert-engine';

// ─────────────────────────────────────────────────────────────
// Safe (Gnosis) ABI surface scanned per watch
// ─────────────────────────────────────────────────────────────

/**
 * The three operational events. topic0 values are derived at load time from
 * the pinned keccak256 implementation (lib/keccak256.ts), never hardcoded.
 * ApproveHash marks a queued approval; the two execution events close it.
 */
export const SAFE_EVENTS = {
  approveHash: {
    signature: 'ApproveHash(bytes32,address)',
    topic0: eventTopic0('ApproveHash(bytes32,address)'),
  },
  executionSuccess: {
    signature: 'ExecutionSuccess(bytes32,uint256)',
    topic0: eventTopic0('ExecutionSuccess(bytes32,uint256)'),
  },
  executionFailure: {
    signature: 'ExecutionFailure(bytes32,uint256)',
    topic0: eventTopic0('ExecutionFailure(bytes32,uint256)'),
  },
} as const;

/** getOwners() selector — owner set refresh each cycle. */
const GET_OWNERS_SELECTOR = '0xa0e67e2b';

// ─────────────────────────────────────────────────────────────
// Types + tuning
// ─────────────────────────────────────────────────────────────

export interface MultisigWatch {
  id: number;
  safeAddress: string;
  label: string;
  chainId: number;
  staleAfterSeconds: number;
  signerInactiveAfterSeconds: number;
  severity: AlertSeverity;
  isActive: boolean;
  lastCheckedBlock: number | null;
  lastError: string | null;
  consecutiveFailures: number;
  createdAt: string;
  updatedAt: string;
}

export interface MultisigPollSummary {
  activeWatches: number;
  logsMatched: number;
  /** Queued-tx rows upserted from ApproveHash events. */
  approvals: number;
  /** Queued-tx rows closed by an execution event. */
  executions: number;
  staleAlerts: number;
  signerAlerts: number;
  /** Watches left in errored state this run. */
  errored: number;
  /** True when the multisig_watches table is missing (migration not applied). */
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
const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

// ─────────────────────────────────────────────────────────────
// Row mapping (SELECT-list order must match)
// ─────────────────────────────────────────────────────────────

export const MULTISIG_WATCH_COLUMNS = `
  id, safe_address, label, chain_id, stale_after_seconds,
  signer_inactive_after_seconds, severity, is_active, last_checked_block,
  last_error, consecutive_failures, created_at, updated_at
`;

export function rowToWatch(r: any): MultisigWatch {
  return {
    id: Number(r.id),
    safeAddress: String(r.safe_address),
    label: String(r.label),
    chainId: Number(r.chain_id),
    staleAfterSeconds: Number(r.stale_after_seconds ?? 259200),
    signerInactiveAfterSeconds: Number(r.signer_inactive_after_seconds ?? 2592000),
    severity: (r.severity || 'warning') as AlertSeverity,
    isActive: Boolean(r.is_active),
    lastCheckedBlock:
      r.last_checked_block != null ? Number(r.last_checked_block) : null,
    lastError: r.last_error ?? null,
    consecutiveFailures: Number(r.consecutive_failures ?? 0),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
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
// ABI helpers — pure, exported for tests
// ─────────────────────────────────────────────────────────────

/**
 * Decode an ABI-encoded address[] as returned by eth_call getOwners().
 * Layout: 32-byte offset, 32-byte length, then one left-padded word per
 * address. Returns validated lowercase 0x addresses; anything malformed
 * yields null (caller degrades the watch instead of trusting the data).
 */
export function decodeOwnersResult(data: unknown): string[] | null {
  if (typeof data !== 'string' || !/^0x([0-9a-fA-F]{64})+$/.test(data)) return null;
  const words = data.slice(2).match(/.{64}/g) ?? [];
  if (words.length < 2) return null;
  const length = Number.parseInt(words[1]!, 16);
  if (!Number.isSafeInteger(length) || words.length !== 2 + length) return null;
  const owners: string[] = [];
  for (const word of words.slice(2)) {
    if (!/^0{24}[0-9a-fA-F]{40}$/.test(word)) return null;
    owners.push(`0x${word.slice(24).toLowerCase()}`);
  }
  return owners;
}

/** Extract a validated 0x address from a 32-byte indexed event topic. */
function addressFromTopic(topic: unknown): string | null {
  if (typeof topic !== 'string' || !HEX_32_BYTES.test(topic)) return null;
  const addr = `0x${topic.slice(26).toLowerCase()}`;
  return HEX_ADDRESS.test(addr) ? addr : null;
}

/** Extract a validated 0x bytes32 hash from an indexed event topic. */
function hashFromTopic(topic: unknown): string | null {
  return typeof topic === 'string' && HEX_32_BYTES.test(topic) ? topic.toLowerCase() : null;
}

// ─────────────────────────────────────────────────────────────
// Poller
// ─────────────────────────────────────────────────────────────

type QueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;
type FireFn = (input: MultisigAlertInput) => Promise<number | null>;

export interface PollDeps {
  queryFn?: QueryFn;
  fetchImpl?: typeof fetch;
  fireFn?: FireFn;
  rpcUrlForChain?: (chainId: number) => string | null;
}

async function markErrored(
  queryFn: QueryFn,
  watch: MultisigWatch,
  message: string
): Promise<void> {
  await queryFn(
    `UPDATE skynet.multisig_watches
        SET last_error = $2,
            consecutive_failures = consecutive_failures + 1,
            updated_at = NOW()
      WHERE id = $1`,
    [watch.id, message.slice(0, 500)]
  );
  logger.warn('[MultisigWatch] watch errored', {
    watchId: watch.id,
    label: watch.label,
    safeAddress: watch.safeAddress,
    error: message.slice(0, 200),
  });
}

/** Upsert the current owner set; new owners start their liveness clock now. */
async function refreshOwners(
  queryFn: QueryFn,
  watch: MultisigWatch,
  owners: string[]
): Promise<void> {
  for (const owner of owners) {
    await queryFn(
      `INSERT INTO skynet.multisig_signers (watch_id, signer_address)
       VALUES ($1, $2)
       ON CONFLICT (watch_id, lower(signer_address)) DO NOTHING`,
      [watch.id, owner]
    );
  }
}

async function recordApproval(
  queryFn: QueryFn,
  watch: MultisigWatch,
  safeTxHash: string,
  signer: string | null
): Promise<void> {
  await queryFn(
    `INSERT INTO skynet.multisig_queued_txs (watch_id, safe_tx_hash, last_approval_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (watch_id, lower(safe_tx_hash))
     DO UPDATE SET last_approval_at = NOW(), updated_at = NOW()`,
    [watch.id, safeTxHash]
  );
  if (signer) {
    // Acting again re-arms the liveness alert for this signer.
    await queryFn(
      `INSERT INTO skynet.multisig_signers (watch_id, signer_address, last_active_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (watch_id, lower(signer_address))
       DO UPDATE SET last_active_at = NOW(), inactive_alerted_at = NULL, updated_at = NOW()`,
      [watch.id, signer]
    );
  }
}

async function recordExecution(
  queryFn: QueryFn,
  watch: MultisigWatch,
  safeTxHash: string
): Promise<void> {
  await queryFn(
    `INSERT INTO skynet.multisig_queued_txs (watch_id, safe_tx_hash, executed_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (watch_id, lower(safe_tx_hash))
     DO UPDATE SET executed_at = COALESCE(skynet.multisig_queued_txs.executed_at, NOW()),
                   updated_at = NOW()`,
    [watch.id, safeTxHash]
  );
}

/**
 * Fire (once) for every queued tx older than the watch's staleness
 * threshold, then for every signer idle past the liveness threshold. Each
 * alert is stamped so exactly one page per subject — the engine's
 * fingerprint dedup is the second line of defence.
 */
async function sweepStaleAndLiveness(
  queryFn: QueryFn,
  fireFn: FireFn,
  watch: MultisigWatch,
  summary: MultisigPollSummary
): Promise<void> {
  const staleTxs = await queryFn(
    `SELECT id, safe_tx_hash,
            EXTRACT(EPOCH FROM (NOW() - first_seen_at))::bigint AS age_seconds
       FROM skynet.multisig_queued_txs
      WHERE watch_id = $1
        AND executed_at IS NULL
        AND stale_alerted_at IS NULL
        AND first_seen_at < NOW() - ($2::int * INTERVAL '1 second')
      ORDER BY first_seen_at`,
    [watch.id, watch.staleAfterSeconds]
  );
  for (const tx of staleTxs.rows) {
    try {
      const alertId = await fireFn({
        watchId: watch.id,
        label: watch.label,
        safeAddress: watch.safeAddress,
        kind: 'stale_tx',
        severity: watch.severity,
        subject: String(tx.safe_tx_hash),
        ageHours: Math.floor(Number(tx.age_seconds ?? 0) / 3600),
      });
      if (alertId != null) summary.staleAlerts++;
      await queryFn(
        `UPDATE skynet.multisig_queued_txs SET stale_alerted_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [tx.id]
      );
    } catch (err: any) {
      // A delivery/insert failure for one tx must not lose the rest.
      logger.error('[MultisigWatch] failed to fire stale-tx alert',
        err instanceof Error ? err : new Error(String(err)),
        { watchId: watch.id });
    }
  }

  const idleSigners = await queryFn(
    `SELECT id, signer_address,
            EXTRACT(EPOCH FROM (NOW() - COALESCE(last_active_at, first_seen_at)))::bigint AS age_seconds
       FROM skynet.multisig_signers
      WHERE watch_id = $1
        AND inactive_alerted_at IS NULL
        AND COALESCE(last_active_at, first_seen_at) < NOW() - ($2::int * INTERVAL '1 second')
      ORDER BY signer_address`,
    [watch.id, watch.signerInactiveAfterSeconds]
  );
  for (const signer of idleSigners.rows) {
    try {
      const alertId = await fireFn({
        watchId: watch.id,
        label: watch.label,
        safeAddress: watch.safeAddress,
        kind: 'signer_inactive',
        severity: watch.severity,
        subject: String(signer.signer_address),
        ageHours: Math.floor(Number(signer.age_seconds ?? 0) / 3600),
      });
      if (alertId != null) summary.signerAlerts++;
      await queryFn(
        `UPDATE skynet.multisig_signers SET inactive_alerted_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [signer.id]
      );
    } catch (err: any) {
      logger.error('[MultisigWatch] failed to fire signer-liveness alert',
        err instanceof Error ? err : new Error(String(err)),
        { watchId: watch.id });
    }
  }
}

/**
 * One poll cycle over all active watches. Never throws.
 * Deps are injectable for tests; production uses lib/db + global fetch.
 */
export async function pollMultisigWatches(
  deps: PollDeps = {}
): Promise<MultisigPollSummary> {
  const queryFn: QueryFn = deps.queryFn ?? query;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const fireFn: FireFn = deps.fireFn ?? fireMultisigAlert;
  const urlForChain = deps.rpcUrlForChain ?? rpcUrlForChain;

  const summary: MultisigPollSummary = {
    activeWatches: 0,
    logsMatched: 0,
    approvals: 0,
    executions: 0,
    staleAlerts: 0,
    signerAlerts: 0,
    errored: 0,
    tableMissing: false,
  };

  let watches: MultisigWatch[];
  try {
    const res = await queryFn(
      `SELECT ${MULTISIG_WATCH_COLUMNS} FROM skynet.multisig_watches WHERE is_active ORDER BY id`
    );
    watches = res.rows.map(rowToWatch);
  } catch (err: any) {
    if (err?.message?.includes('does not exist')) {
      // Migration 161 not applied yet — idle quietly, this is expected pre-deploy.
      summary.tableMissing = true;
      return summary;
    }
    logger.error('[MultisigWatch] failed to load watches',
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
      logger.warn('[MultisigWatch] eth_blockNumber failed', {
        chainId: watch.chainId,
        error: tip.error,
      });
      chainTips.set(watch.chainId, null);
      continue;
    }
    chainTips.set(watch.chainId, parseHexBlockNumber(tip.result));
  }

  const scanTopics = [
    SAFE_EVENTS.approveHash.topic0,
    SAFE_EVENTS.executionSuccess.topic0,
    SAFE_EVENTS.executionFailure.topic0,
  ];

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

      // 1) Refresh the owner set — a Safe that reverts getOwners() is a
      // misconfigured watch; mark it errored rather than trusting nothing.
      const ownersResult = await jsonRpcCall(
        rpcUrl,
        'eth_call',
        [{ to: watch.safeAddress, data: GET_OWNERS_SELECTOR }, 'latest'],
        fetchImpl
      );
      if (!ownersResult.ok) {
        summary.errored++;
        await markErrored(queryFn, watch, `getOwners() failed: ${ownersResult.error}`);
        continue;
      }
      const owners = decodeOwnersResult(ownersResult.result);
      if (owners == null) {
        summary.errored++;
        await markErrored(queryFn, watch, 'getOwners() returned malformed data');
        continue;
      }
      await refreshOwners(queryFn, watch, owners);

      // 2) Scan (last_checked_block, tip] for approval/execution events.
      const latest = tip - CONFIRMATIONS;
      if (latest < 0) continue; // chain too young — nothing to scan

      const fromBlock =
        watch.lastCheckedBlock != null
          ? watch.lastCheckedBlock + 1
          : Math.max(0, latest - INITIAL_BACKFILL_BLOCKS + 1);

      if (fromBlock <= latest) {
        const toBlock = Math.min(latest, fromBlock + MAX_BLOCKS_PER_POLL - 1);

        const logsResult = await jsonRpcCall(
          rpcUrl,
          'eth_getLogs',
          [
            {
              address: watch.safeAddress,
              fromBlock: `0x${fromBlock.toString(16)}`,
              toBlock: `0x${toBlock.toString(16)}`,
              // OR semantics: any of the three operational topics matches.
              topics: [scanTopics],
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
        let approvals = 0;
        let executions = 0;

        for (const log of logs) {
          if (!log || typeof log !== 'object') continue;
          // RPC output is hostile: validate topics before they reach the DB.
          const topics = Array.isArray(log.topics) ? log.topics : [];
          const topic0 = typeof topics[0] === 'string' ? topics[0].toLowerCase() : '';

          if (topic0 === SAFE_EVENTS.approveHash.topic0) {
            const safeTxHash = hashFromTopic(topics[1]);
            if (!safeTxHash) continue;
            const signer = addressFromTopic(topics[2]);
            await recordApproval(queryFn, watch, safeTxHash, signer);
            approvals++;
            summary.logsMatched++;
          } else if (
            topic0 === SAFE_EVENTS.executionSuccess.topic0 ||
            topic0 === SAFE_EVENTS.executionFailure.topic0
          ) {
            const safeTxHash = hashFromTopic(topics[1]);
            if (!safeTxHash) continue;
            await recordExecution(queryFn, watch, safeTxHash);
            executions++;
            summary.logsMatched++;
          }
        }

        summary.approvals += approvals;
        summary.executions += executions;

        // Advance the cursor only on success; clears the errored state.
        await queryFn(
          `UPDATE skynet.multisig_watches
              SET last_checked_block = $2,
                  last_error = NULL,
                  consecutive_failures = 0,
                  updated_at = NOW()
            WHERE id = $1`,
          [watch.id, toBlock]
        );
      } else if (watch.lastError != null || watch.consecutiveFailures > 0) {
        // Up to date — clear any previous errored state.
        await queryFn(
          `UPDATE skynet.multisig_watches
              SET last_error = NULL, consecutive_failures = 0, updated_at = NOW()
            WHERE id = $1`,
          [watch.id]
        );
      }

      // 3) + 4) Stale queue / signer liveness sweeps run even when the log
      // scan was a no-op — staleness is wall-clock, not block-driven.
      await sweepStaleAndLiveness(queryFn, fireFn, watch, summary);
    } catch (err: any) {
      // Per-watch isolation: a bad row/DB hiccup must not kill the cycle.
      summary.errored++;
      logger.error('[MultisigWatch] poll failed for watch',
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

export function startMultisigWatchPoller(intervalMs = 60_000): void {
  if (_watchInterval || _bootTimeout) return; // already running
  // #375 — report every cycle to the job monitor (state, heartbeat, failure alert)
  const run = () =>
    pollMultisigWatches()
      .then(() => reportJobRun('MultisigWatchPoller', true))
      .catch((err) => {
        reportJobRun('MultisigWatchPoller', false, err);
        logger.error('[MultisigWatch] poll cycle error',
          err instanceof Error ? err : new Error(String(err)));
      });
  // Delay the first run so boot-time migrations/jobs settle first.
  _bootTimeout = setTimeout(() => {
    _bootTimeout = null;
    run();
  }, 30_000);
  _watchInterval = setInterval(run, intervalMs);
  logger.info(`[MultisigWatch] poller started, interval=${intervalMs}ms`);
}

export function stopMultisigWatchPoller(): void {
  if (_bootTimeout) {
    clearTimeout(_bootTimeout);
    _bootTimeout = null;
  }
  if (_watchInterval) {
    clearInterval(_watchInterval);
    _watchInterval = null;
  }
}
