/**
 * Issue #745: Privileged-operation monitoring for watched ecosystem contracts.
 *
 * Watches live in skynet.privileged_op_watches (migration 146). This poller
 * runs every 60 s as a background job and, per active watch, expands op_type
 * into the standard ABI event topics for that privileged-operation class
 * (EIP-1967 proxy upgrades, Ownable ownership transfers, AccessControl role
 * changes, Safe-style multisig signer/threshold changes) and scans
 * eth_getLogs(address, topics=[...]) over (last_checked_block, chain_tip].
 * Watches with a custom topic0 (mandatory for param_update, whose events are
 * contract-specific) scan just that topic. Each matching log fires one
 * 'privileged_op' alert via the canonical alert engine
 * (firePrivilegedOpAlert in lib/alert-engine.ts).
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
import { eventTopic0 } from './keccak256';
import { parseHexBlockNumber } from './rpc-probes';
import { rpcUrlForChain } from './contract-watches';
import {
  firePrivilegedOpAlert,
  type AlertSeverity,
  type PrivilegedOpAlertInput,
} from './alert-engine';

// ─────────────────────────────────────────────────────────────
// Privileged-operation classes → standard ABI event topics
// ─────────────────────────────────────────────────────────────

export const PRIVILEGED_OP_TYPES = [
  'proxy_upgrade',
  'owner_change',
  'admin_change',
  'signer_change',
  'param_update',
] as const;

export type PrivilegedOpType = (typeof PRIVILEGED_OP_TYPES)[number];

/** Human-readable op class for alert messages. */
export const OP_TYPE_LABELS: Record<PrivilegedOpType, string> = {
  proxy_upgrade: 'proxy upgrade',
  owner_change: 'ownership change',
  admin_change: 'admin/role change',
  signer_change: 'multisig signer change',
  param_update: 'critical parameter update',
};

export interface PrivilegedEventDef {
  signature: string;
  topic0: string;
}

function defs(signatures: string[]): PrivilegedEventDef[] {
  return signatures.map((signature) => ({ signature, topic0: eventTopic0(signature) }));
}

/**
 * Standard events per op class. topic0 values are derived at load time from
 * the pinned keccak256 implementation (lib/keccak256.ts), never hardcoded.
 *
 *  - proxy_upgrade: EIP-1967 transparent/UUPS/beacon proxies
 *  - owner_change:  Ownable + Ownable2Step (OpenZeppelin)
 *  - admin_change:  AccessControl role grants/revokes/admin changes
 *  - signer_change: Safe (Gnosis) multisig owner/threshold changes
 *  - param_update:  contract-specific — no standard events; a watch of this
 *                   class must carry its own topic0 (enforced by migration 146).
 */
export const PRIVILEGED_OP_EVENTS: Record<PrivilegedOpType, readonly PrivilegedEventDef[]> = {
  proxy_upgrade: defs([
    'Upgraded(address)',
    'AdminChanged(address,address)',
    'BeaconUpgraded(address)',
  ]),
  owner_change: defs([
    'OwnershipTransferred(address,address)',
    'OwnershipTransferStarted(address,address)',
  ]),
  admin_change: defs([
    'RoleGranted(bytes32,address,address)',
    'RoleRevoked(bytes32,address,address)',
    'RoleAdminChanged(bytes32,bytes32,bytes32)',
  ]),
  signer_change: defs([
    'AddedOwner(address)',
    'RemovedOwner(address)',
    'ChangedThreshold(uint256)',
  ]),
  param_update: [],
};

// ─────────────────────────────────────────────────────────────
// Types + tuning
// ─────────────────────────────────────────────────────────────

export interface PrivilegedOpWatch {
  id: number;
  address: string;
  opType: PrivilegedOpType;
  /** Custom topic override; null = scan the op class's standard events. */
  topic0: string | null;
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

export interface PrivilegedOpsPollSummary {
  activeWatches: number;
  logsMatched: number;
  alertsFired: number;
  /** Watches left in errored state this run. */
  errored: number;
  /** True when the privileged_op_watches table is missing (migration not applied). */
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

export const PRIVILEGED_WATCH_COLUMNS = `
  id, address, op_type, topic0, event_signature, label, chain_id, severity,
  is_active, last_checked_block, last_match_at, last_error,
  consecutive_failures, created_at, updated_at
`;

export function rowToWatch(r: any): PrivilegedOpWatch {
  return {
    id: Number(r.id),
    address: String(r.address),
    opType: String(r.op_type) as PrivilegedOpType,
    topic0: r.topic0 != null ? String(r.topic0).toLowerCase() : null,
    eventSignature: r.event_signature ?? null,
    label: String(r.label),
    chainId: Number(r.chain_id),
    severity: (r.severity || 'critical') as AlertSeverity,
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

/** Event definitions scanned for a watch (custom topic or the standard set). */
export function eventsForWatch(watch: PrivilegedOpWatch): PrivilegedEventDef[] {
  if (watch.topic0) {
    return [{ signature: watch.eventSignature ?? 'custom event', topic0: watch.topic0 }];
  }
  return [...PRIVILEGED_OP_EVENTS[watch.opType]];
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
type FireFn = (input: PrivilegedOpAlertInput) => Promise<number | null>;

export interface PollDeps {
  queryFn?: QueryFn;
  fetchImpl?: typeof fetch;
  fireFn?: FireFn;
  rpcUrlForChain?: (chainId: number) => string | null;
}

async function markErrored(
  queryFn: QueryFn,
  watch: PrivilegedOpWatch,
  message: string
): Promise<void> {
  await queryFn(
    `UPDATE skynet.privileged_op_watches
        SET last_error = $2,
            consecutive_failures = consecutive_failures + 1,
            updated_at = NOW()
      WHERE id = $1`,
    [watch.id, message.slice(0, 500)]
  );
  logger.warn('[PrivilegedOps] watch errored', {
    watchId: watch.id,
    label: watch.label,
    opType: watch.opType,
    error: message.slice(0, 200),
  });
}

/**
 * One poll cycle over all active watches. Never throws.
 * Deps are injectable for tests; production uses lib/db + global fetch.
 */
export async function pollPrivilegedOpWatches(
  deps: PollDeps = {}
): Promise<PrivilegedOpsPollSummary> {
  const queryFn: QueryFn = deps.queryFn ?? query;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const fireFn: FireFn = deps.fireFn ?? firePrivilegedOpAlert;
  const urlForChain = deps.rpcUrlForChain ?? rpcUrlForChain;

  const summary: PrivilegedOpsPollSummary = {
    activeWatches: 0,
    logsMatched: 0,
    alertsFired: 0,
    errored: 0,
    tableMissing: false,
  };

  let watches: PrivilegedOpWatch[];
  try {
    const res = await queryFn(
      `SELECT ${PRIVILEGED_WATCH_COLUMNS} FROM skynet.privileged_op_watches WHERE is_active ORDER BY id`
    );
    watches = res.rows.map(rowToWatch);
  } catch (err: any) {
    if (err?.message?.includes('does not exist')) {
      // Migration 146 not applied yet — idle quietly, this is expected pre-deploy.
      summary.tableMissing = true;
      return summary;
    }
    logger.error('[PrivilegedOps] failed to load watches',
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
      logger.warn('[PrivilegedOps] eth_blockNumber failed', {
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
      const events = eventsForWatch(watch);
      if (events.length === 0) {
        // param_update without a topic — unreachable via the API/DB CHECK,
        // so a row like this means manual DB edits; degrade, don't crash.
        summary.errored++;
        await markErrored(queryFn, watch, `no event topics for op_type ${watch.opType}`);
        continue;
      }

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
            `UPDATE skynet.privileged_op_watches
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
            // OR semantics: any of the op class's standard topics matches.
            topics: [events.map((e) => e.topic0)],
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
      const sigByTopic = new Map(events.map((e) => [e.topic0.toLowerCase(), e.signature]));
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
        const logTopic0 =
          Array.isArray(log.topics) && typeof log.topics[0] === 'string'
            ? log.topics[0].toLowerCase()
            : '';
        const eventSignature = sigByTopic.get(logTopic0) ?? null;

        matched++;
        summary.logsMatched++;
        try {
          const alertId = await fireFn({
            watchId: watch.id,
            label: watch.label,
            address: watch.address,
            opType: watch.opType,
            eventSignature,
            severity: watch.severity,
            txHash,
            logIndex,
            blockNumber,
          });
          if (alertId != null) summary.alertsFired++;
        } catch (err: any) {
          // A delivery/insert failure for one log must not lose the rest.
          logger.error('[PrivilegedOps] failed to fire alert',
            err instanceof Error ? err : new Error(String(err)),
            { watchId: watch.id });
        }
      }

      // Advance the cursor only on success; clears the errored state.
      await queryFn(
        `UPDATE skynet.privileged_op_watches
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
      logger.error('[PrivilegedOps] poll failed for watch',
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

export function startPrivilegedOpsPoller(intervalMs = 60_000): void {
  if (_watchInterval || _bootTimeout) return; // already running
  // #375 — report every cycle to the job monitor (state, heartbeat, failure alert)
  const run = () =>
    pollPrivilegedOpWatches()
      .then(() => reportJobRun('PrivilegedOpsPoller', true))
      .catch((err) => {
        reportJobRun('PrivilegedOpsPoller', false, err);
        logger.error('[PrivilegedOps] poll cycle error',
          err instanceof Error ? err : new Error(String(err)));
      });
  // Delay the first run so boot-time migrations/jobs settle first.
  _bootTimeout = setTimeout(() => {
    _bootTimeout = null;
    run();
  }, 30_000);
  _watchInterval = setInterval(run, intervalMs);
  logger.info(`[PrivilegedOps] poller started, interval=${intervalMs}ms`);
}

export function stopPrivilegedOpsPoller(): void {
  if (_bootTimeout) {
    clearTimeout(_bootTimeout);
    _bootTimeout = null;
  }
  if (_watchInterval) {
    clearInterval(_watchInterval);
    _watchInterval = null;
  }
}
