/**
 * Issue #747: Cross-chain bridge invariant monitoring (lock/mint parity,
 * reserve backing).
 *
 * Watches live in skynet.bridge_watches (migration 144). This poller runs as
 * a background job and, per active watch, eth_calls both sides of the bridge:
 *
 *   locked  = uint256 returned by lock_calldata  on the lock contract  (source chain)
 *   minted  = uint256 returned by mint_calldata  on the mint contract  (destination chain)
 *
 * The invariant is parity: ratio = minted / locked must stay inside the
 * watch's tolerance band, |ratio - 1| <= tolerance_pct / 100. Minted supply
 * with zero locked collateral is always a breach (unbacked representation).
 *
 * On a breach the poller fires a 'bridge_invariant' alert via the canonical
 * alert engine (fireBridgeInvariantAlert in lib/alert-engine.ts); when the
 * ratio is back inside the band it auto-resolves the bridge's active alerts
 * (resolveBridgeInvariantAlert). Every sample is exported as the
 * skynet_bridge_parity_ratio Prometheus gauge labeled by bridge.
 *
 * Degradation contract: the upstream XDC RPC is known to 502/403, so NO RPC
 * or DB failure may crash the job or the process. A failed watch is marked
 * errored (last_error + consecutive_failures) and recovers automatically on
 * the first successful poll. All RPC output is validated before use — it is
 * hostile input.
 */

import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { reportJobRun } from './job-monitor';
import { jsonRpcCall, rpcUrlForChain } from './contract-watches';
import {
  fireBridgeInvariantAlert,
  resolveBridgeInvariantAlert,
  type AlertSeverity,
  type BridgeInvariantAlertInput,
} from './alert-engine';
import { recordBridgeParity, recordBridgeInvariantBreach } from './metrics';

// ─────────────────────────────────────────────────────────────
// Types + tuning
// ─────────────────────────────────────────────────────────────

export interface BridgeWatch {
  id: number;
  label: string;
  asset: string;
  lockChainId: number;
  lockAddress: string;
  lockCalldata: string;
  mintChainId: number;
  mintAddress: string;
  mintCalldata: string;
  tolerancePct: number;
  severity: AlertSeverity;
  isActive: boolean;
  lastLocked: string | null;
  lastMinted: string | null;
  lastRatio: number | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  createdAt: string;
  updatedAt: string;
}

export interface BridgePollSummary {
  activeWatches: number;
  checked: number;
  breaches: number;
  alertsFired: number;
  /** Active alerts auto-resolved because parity returned to the band. */
  resolved: number;
  /** Watches left in errored state this run. */
  errored: number;
  /** True when the bridge_watches table is missing (migration not applied). */
  tableMissing: boolean;
}

/** ERC-20 totalSupply() selector — the default mint-side view call. */
export const TOTAL_SUPPLY_SELECTOR = '0x18160ddd';

/** uint256 ABI return: 0x + up to 64 hex chars (left-padded to 32 bytes). */
const UINT256_HEX = /^0x[0-9a-fA-F]{1,64}$/;

// ─────────────────────────────────────────────────────────────
// Row mapping (SELECT-list order must match)
// ─────────────────────────────────────────────────────────────

export const BRIDGE_COLUMNS = `
  id, label, asset, lock_chain_id, lock_address, lock_calldata,
  mint_chain_id, mint_address, mint_calldata, tolerance_pct, severity,
  is_active, last_locked, last_minted, last_ratio, last_checked_at,
  last_error, consecutive_failures, created_at, updated_at
`;

export function rowToBridgeWatch(r: any): BridgeWatch {
  return {
    id: Number(r.id),
    label: String(r.label),
    asset: String(r.asset),
    lockChainId: Number(r.lock_chain_id),
    lockAddress: String(r.lock_address).toLowerCase(),
    lockCalldata: String(r.lock_calldata).toLowerCase(),
    mintChainId: Number(r.mint_chain_id),
    mintAddress: String(r.mint_address).toLowerCase(),
    mintCalldata: String(r.mint_calldata).toLowerCase(),
    tolerancePct: Number(r.tolerance_pct),
    severity: (r.severity || 'critical') as AlertSeverity,
    isActive: Boolean(r.is_active),
    lastLocked: r.last_locked != null ? String(r.last_locked) : null,
    lastMinted: r.last_minted != null ? String(r.last_minted) : null,
    lastRatio: r.last_ratio != null ? Number(r.last_ratio) : null,
    lastCheckedAt: r.last_checked_at ?? null,
    lastError: r.last_error ?? null,
    consecutiveFailures: Number(r.consecutive_failures ?? 0),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

// ─────────────────────────────────────────────────────────────
// Invariant math — pure, unit-tested
// ─────────────────────────────────────────────────────────────

/**
 * Parity ratio minted / locked with 6-decimal precision, computed in BigInt
 * so full uint256 ranges never hit float overflow. Zero locked collateral:
 * ratio 1 when nothing is minted (empty bridge is at parity), Infinity when
 * anything is minted (unbacked representation — always a breach).
 */
export function parityRatio(locked: bigint, minted: bigint): number {
  if (locked === 0n) return minted === 0n ? 1 : Infinity;
  return Number((minted * 1_000_000n) / locked) / 1_000_000;
}

/** True when the ratio sits outside |ratio - 1| <= tolerancePct / 100. */
export function isBreach(ratio: number, tolerancePct: number): boolean {
  if (!Number.isFinite(ratio)) return true;
  return Math.abs(ratio - 1) > tolerancePct / 100;
}

// ─────────────────────────────────────────────────────────────
// RPC helper — decode one uint256 view call, never throws
// ─────────────────────────────────────────────────────────────

async function readUint256(
  rpcUrl: string,
  address: string,
  calldata: string,
  fetchImpl: typeof fetch
): Promise<{ ok: true; value: bigint } | { ok: false; error: string }> {
  const res = await jsonRpcCall(
    rpcUrl,
    'eth_call',
    [{ to: address, data: calldata }, 'latest'],
    fetchImpl
  );
  if (!res.ok) return { ok: false, error: res.error ?? 'rpc_error' };
  // RPC output is hostile: a malformed result must fail the watch, not
  // produce a garbage BigInt or a crash.
  if (typeof res.result !== 'string' || !UINT256_HEX.test(res.result)) {
    return { ok: false, error: 'invalid_uint256_result' };
  }
  return { ok: true, value: BigInt(res.result) };
}

// ─────────────────────────────────────────────────────────────
// Poller
// ─────────────────────────────────────────────────────────────

type QueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;
type FireFn = (input: BridgeInvariantAlertInput) => Promise<number | null>;
type ResolveFn = (bridgeId: number | string) => Promise<number>;

export interface BridgePollDeps {
  queryFn?: QueryFn;
  fetchImpl?: typeof fetch;
  fireFn?: FireFn;
  resolveFn?: ResolveFn;
  rpcUrlForChain?: (chainId: number) => string | null;
  /** Injectable for tests; production uses lib/metrics. */
  recordParityFn?: (bridge: string, ratio: number) => void;
  recordBreachFn?: (bridge: string) => void;
}

function sanitizeError(err: unknown, maxLen = 300): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, maxLen);
}

async function markErrored(
  queryFn: QueryFn,
  watch: BridgeWatch,
  message: string
): Promise<void> {
  await queryFn(
    `UPDATE skynet.bridge_watches
        SET last_error = $2,
            consecutive_failures = consecutive_failures + 1,
            updated_at = NOW()
      WHERE id = $1`,
    [watch.id, message.slice(0, 500)]
  );
  logger.warn('[BridgeInvariants] watch errored', {
    watchId: watch.id,
    label: watch.label,
    error: message.slice(0, 200),
  });
}

/**
 * One poll cycle over all active bridge watches. Never throws.
 * Deps are injectable for tests; production uses lib/db + global fetch.
 */
export async function pollBridgeWatches(deps: BridgePollDeps = {}): Promise<BridgePollSummary> {
  const queryFn: QueryFn = deps.queryFn ?? query;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const fireFn: FireFn = deps.fireFn ?? fireBridgeInvariantAlert;
  const resolveFn: ResolveFn = deps.resolveFn ?? resolveBridgeInvariantAlert;
  const urlForChain = deps.rpcUrlForChain ?? rpcUrlForChain;
  const recordParity = deps.recordParityFn ?? recordBridgeParity;
  const recordBreach = deps.recordBreachFn ?? recordBridgeInvariantBreach;

  const summary: BridgePollSummary = {
    activeWatches: 0,
    checked: 0,
    breaches: 0,
    alertsFired: 0,
    resolved: 0,
    errored: 0,
    tableMissing: false,
  };

  let watches: BridgeWatch[];
  try {
    const res = await queryFn(
      `SELECT ${BRIDGE_COLUMNS} FROM skynet.bridge_watches WHERE is_active ORDER BY id`
    );
    watches = res.rows.map(rowToBridgeWatch);
  } catch (err: any) {
    if (err?.message?.includes('does not exist')) {
      // Migration 144 not applied yet — idle quietly, this is expected pre-deploy.
      summary.tableMissing = true;
      return summary;
    }
    logger.error('[BridgeInvariants] failed to load watches',
      err instanceof Error ? err : new Error(String(err)));
    return summary;
  }

  summary.activeWatches = watches.length;

  for (const watch of watches) {
    try {
      const lockRpc = urlForChain(watch.lockChainId);
      const mintRpc = urlForChain(watch.mintChainId);
      if (!lockRpc || !mintRpc) {
        summary.errored++;
        await markErrored(
          queryFn,
          watch,
          `unsupported chain_id (lock=${watch.lockChainId}, mint=${watch.mintChainId})`
        );
        continue;
      }

      // The two chains are independent — read both sides concurrently.
      const [lockedRes, mintedRes] = await Promise.all([
        readUint256(lockRpc, watch.lockAddress, watch.lockCalldata, fetchImpl),
        readUint256(mintRpc, watch.mintAddress, watch.mintCalldata, fetchImpl),
      ]);

      if (!lockedRes.ok) {
        summary.errored++;
        await markErrored(queryFn, watch, `lock-side eth_call failed: ${lockedRes.error}`);
        continue;
      }
      if (!mintedRes.ok) {
        summary.errored++;
        await markErrored(queryFn, watch, `mint-side eth_call failed: ${mintedRes.error}`);
        continue;
      }

      const ratio = parityRatio(lockedRes.value, mintedRes.value);
      const breached = isBreach(ratio, watch.tolerancePct);

      summary.checked++;
      try {
        recordParity(watch.label, ratio);
      } catch {
        // Metrics must never break the poll cycle.
      }

      // Persist the sample; clears any previous errored state.
      await queryFn(
        `UPDATE skynet.bridge_watches
            SET last_locked = $2,
                last_minted = $3,
                last_ratio = $4,
                last_checked_at = NOW(),
                last_error = NULL,
                consecutive_failures = 0,
                updated_at = NOW()
          WHERE id = $1`,
        [
          watch.id,
          lockedRes.value.toString(),
          mintedRes.value.toString(),
          Number.isFinite(ratio) ? ratio : null,
        ]
      );

      if (breached) {
        summary.breaches++;
        try {
          recordBreach(watch.label);
        } catch {
          // Metrics must never break the poll cycle.
        }
        try {
          const alertId = await fireFn({
            bridgeId: watch.id,
            label: watch.label,
            asset: watch.asset,
            locked: lockedRes.value.toString(),
            minted: mintedRes.value.toString(),
            ratio,
            tolerancePct: watch.tolerancePct,
            severity: watch.severity,
          });
          if (alertId != null) summary.alertsFired++;
        } catch (err: any) {
          // A delivery/insert failure must not lose the sample above.
          logger.error('[BridgeInvariants] failed to fire alert',
            err instanceof Error ? err : new Error(String(err)),
            { watchId: watch.id });
        }
      } else {
        // Inside the band: auto-resolve any active alert for this bridge.
        try {
          summary.resolved += await resolveFn(watch.id);
        } catch (err: any) {
          logger.error('[BridgeInvariants] failed to resolve alerts',
            err instanceof Error ? err : new Error(String(err)),
            { watchId: watch.id });
        }
      }
    } catch (err: any) {
      // Per-watch isolation: a bad row/DB hiccup must not kill the cycle.
      summary.errored++;
      logger.error('[BridgeInvariants] poll failed for watch',
        err instanceof Error ? err : new Error(String(err)),
        { watchId: watch.id });
      await markErrored(queryFn, watch, sanitizeError(err)).catch(() => {});
    }
  }

  return summary;
}

// ─────────────────────────────────────────────────────────────
// Scheduler — background job (services/background-jobs.ts)
// ─────────────────────────────────────────────────────────────

let _bridgeInterval: NodeJS.Timeout | null = null;
let _bootTimeout: NodeJS.Timeout | null = null;

export function startBridgeInvariantPoller(intervalMs = 120_000): void {
  if (_bridgeInterval || _bootTimeout) return; // already running
  // #375 — report every cycle to the job monitor (state, heartbeat, failure alert)
  const run = () =>
    pollBridgeWatches()
      .then(() => reportJobRun('BridgeInvariantPoller', true))
      .catch((err) => {
        reportJobRun('BridgeInvariantPoller', false, err);
        logger.error('[BridgeInvariants] poll cycle error',
          err instanceof Error ? err : new Error(String(err)));
      });
  // Delay the first run so boot-time migrations/jobs settle first.
  _bootTimeout = setTimeout(() => {
    _bootTimeout = null;
    run();
  }, 30_000);
  _bridgeInterval = setInterval(run, intervalMs);
  logger.info(`[BridgeInvariants] poller started, interval=${intervalMs}ms`);
}

export function stopBridgeInvariantPoller(): void {
  if (_bootTimeout) {
    clearTimeout(_bootTimeout);
    _bootTimeout = null;
  }
  if (_bridgeInterval) {
    clearInterval(_bridgeInterval);
    _bridgeInterval = null;
  }
}
