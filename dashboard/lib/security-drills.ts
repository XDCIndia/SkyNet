/**
 * Issue #742: Security-response drill mode — dry-run relayer actions on a
 * fork/testnet before executing on mainnet.
 *
 * Security-response actions (pause/unpause a bridge, blacklist/unblacklist an
 * address, grant/revoke a role) are signed and relayed by the ops relayer
 * EOA — a misfired calldata blob or a wrong target is expensive on mainnet.
 * A drill rehearses the exact call against a rehearsal chain:
 *
 *   1. The action is encoded into calldata deterministically
 *      (encodeDrillCalldata — selectors derived from the pinned keccak256 in
 *      lib/keccak256.ts, never hardcoded).
 *   2. runSecurityDrill() simulates the call via eth_call FROM the relayer
 *      actor address, so auth gating (onlyOwner / onlyRole / onlyPauser) is
 *      exercised exactly as the live transaction would be. eth_call persists
 *      no state — nothing on the rehearsal chain changes.
 *   3. eth_estimateGas gives the operator the cost the live tx would pay.
 *   4. The outcome (passed / reverted with decoded reason / failed) is
 *      persisted on the drill row as an audit trail for the live decision.
 *
 * Rehearsal target: an explicit fork RPC (rehearsal_rpc_url — e.g. an
 * anvil/hardhat fork of mainnet) or, when unset, the Apothem testnet
 * endpoint. Safety guard: a drill NEVER runs when its resolved rehearsal URL
 * equals the configured main RPC for the drill's chain_id — "rehearsing"
 * against mainnet itself is exactly the accident this feature exists to
 * prevent. Note eth_call never mutates state even there, but the guard keeps
 * the drill semantics honest: a green rehearsal must come from an isolated
 * chain.
 *
 * Degradation contract: no RPC or DB failure may throw out of
 * runSecurityDrill(); failures are recorded on the row (status 'failed',
 * last_error) so the panel shows what happened. All node-reported strings
 * (revert data, block numbers) are validated before use — RPC output is
 * hostile input.
 */

import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { keccak256Hex } from './keccak256';
import { parseHexBlockNumber } from './rpc-probes';
import { rpcUrlForChain } from './contract-watches';

// ─────────────────────────────────────────────────────────────
// Action catalogue + calldata encoding (pure — unit-tested)
// ─────────────────────────────────────────────────────────────

/** 4-byte function selector for an ABI function signature. */
export function functionSelector(signature: string): string {
  return `0x${keccak256Hex(new TextEncoder().encode(signature)).slice(0, 8)}`;
}

export type DrillAction =
  | 'pause'
  | 'unpause'
  | 'blacklist'
  | 'unblacklist'
  | 'grant_role'
  | 'revoke_role';

export const DRILL_ACTIONS: readonly DrillAction[] = [
  'pause',
  'unpause',
  'blacklist',
  'unblacklist',
  'grant_role',
  'revoke_role',
];

/** ABI signature + required params per action. */
const ACTION_ABI: Record<
  DrillAction,
  { signature: string; needsAddress: boolean; needsRole: boolean }
> = {
  pause: { signature: 'pause()', needsAddress: false, needsRole: false },
  unpause: { signature: 'unpause()', needsAddress: false, needsRole: false },
  blacklist: { signature: 'blacklist(address)', needsAddress: true, needsRole: false },
  unblacklist: { signature: 'unblacklist(address)', needsAddress: true, needsRole: false },
  grant_role: { signature: 'grantRole(bytes32,address)', needsAddress: true, needsRole: true },
  revoke_role: { signature: 'revokeRole(bytes32,address)', needsAddress: true, needsRole: true },
};

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;

/** Left-pad a hex value to a 32-byte calldata word. */
function toWord(hexNoPrefix: string): string {
  return hexNoPrefix.replace(/^0x/, '').padStart(64, '0');
}

/**
 * Encode the calldata for a drill action. Throws on missing/invalid params —
 * callers (the API route) validate first; runSecurityDrill re-validates the
 * stored row before simulating because rows can be hand-edited.
 */
export function encodeDrillCalldata(
  action: DrillAction,
  params: { address?: string | null; role?: string | null } = {}
): string {
  const abi = ACTION_ABI[action];
  if (!abi) throw new Error(`unknown action "${String(action)}"`);

  let data = functionSelector(abi.signature);
  if (abi.needsRole) {
    if (!params.role || !BYTES32.test(params.role)) {
      throw new Error(`${action} requires param_role (0x + 64 hex chars)`);
    }
    data += toWord(params.role);
  }
  if (abi.needsAddress) {
    if (!params.address || !EVM_ADDRESS.test(params.address)) {
      throw new Error(`${action} requires param_address (0x + 40 hex chars)`);
    }
    data += toWord(params.address);
  }
  return data.toLowerCase();
}

/** Selector for the Solidity Error(string) revert payload. */
const ERROR_STRING_SELECTOR = '08c379a0';

/**
 * Decode a revert payload's Error(string) reason. Returns null when the data
 * is absent, malformed, or not an Error(string) (e.g. a custom error — the
 * raw hex is then kept as the reason by the caller).
 */
export function decodeRevertReason(data: unknown): string | null {
  if (typeof data !== 'string' || !/^0x[0-9a-fA-F]+$/.test(data)) return null;
  const hex = data.slice(2);
  if (!hex.startsWith(ERROR_STRING_SELECTOR)) return null;
  const words = hex.slice(8).match(/.{64}/g);
  if (!words || words.length < 2) return null;
  const length = Number(BigInt(`0x${words[1]!}`));
  if (!Number.isSafeInteger(length) || length > 1024) return null;
  const reasonHex = words.slice(2).join('').slice(0, length * 2);
  if (reasonHex.length < length * 2) return null;
  try {
    const bytes = new Uint8Array(reasonHex.match(/.{2}/g)!.map((b) => parseInt(b, 16)));
    const reason = new TextDecoder().decode(bytes);
    return reason.length > 0 ? reason : null;
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────
// Row mapping (SELECT-list order must match)
// ─────────────────────────────────────────────────────────────

export type DrillStatus = 'pending' | 'passed' | 'reverted' | 'failed';

export interface SecurityDrill {
  id: number;
  name: string;
  action: DrillAction;
  /** Chain the LIVE action would target (default 50 = XDC mainnet). */
  chainId: number;
  targetAddress: string;
  actorAddress: string;
  paramAddress: string | null;
  paramRole: string | null;
  /** Explicit fork RPC; null = rehearse against Apothem. */
  rehearsalRpcUrl: string | null;
  notes: string | null;
  status: DrillStatus;
  revertReason: string | null;
  gasEstimate: number | null;
  blockNumber: number | null;
  executedAt: string | null;
  executedBy: string | null;
  lastError: string | null;
  runCount: number;
  createdAt: string;
  updatedAt: string;
}

export const SECURITY_DRILL_COLUMNS = `
  id, name, action, chain_id, target_address, actor_address, param_address,
  param_role, rehearsal_rpc_url, notes, status, revert_reason, gas_estimate,
  block_number, executed_at, executed_by, last_error, run_count,
  created_at, updated_at
`;

export function rowToDrill(r: any): SecurityDrill {
  return {
    id: Number(r.id),
    name: String(r.name),
    action: r.action as DrillAction,
    chainId: Number(r.chain_id),
    targetAddress: String(r.target_address).toLowerCase(),
    actorAddress: String(r.actor_address).toLowerCase(),
    paramAddress: r.param_address != null ? String(r.param_address).toLowerCase() : null,
    paramRole: r.param_role ?? null,
    rehearsalRpcUrl: r.rehearsal_rpc_url ?? null,
    notes: r.notes ?? null,
    status: (r.status || 'pending') as DrillStatus,
    revertReason: r.revert_reason ?? null,
    gasEstimate: r.gas_estimate != null ? Number(r.gas_estimate) : null,
    blockNumber: r.block_number != null ? Number(r.block_number) : null,
    executedAt: r.executed_at ?? null,
    executedBy: r.executed_by ?? null,
    lastError: r.last_error ?? null,
    runCount: Number(r.run_count ?? 0),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

// ─────────────────────────────────────────────────────────────
// Rehearsal endpoint resolution + mainnet guard
// ─────────────────────────────────────────────────────────────

/** Normalize an RPC URL for comparison (case + trailing slash). */
function normalizeUrl(url: string): string {
  return url.trim().toLowerCase().replace(/\/+$/, '');
}

/**
 * Resolve the RPC URL the drill rehearses against. Never returns the
 * configured main RPC for the drill's chain_id: an explicit fork URL that
 * points at mainnet, or Apothem resolution accidentally returning it, is
 * refused — a rehearsal must run on an isolated chain.
 */
export function resolveRehearsalRpc(
  drill: Pick<SecurityDrill, 'chainId' | 'rehearsalRpcUrl'>,
  deps: { rpcUrlForChain?: (chainId: number) => string | null } = {}
): { ok: true; url: string } | { ok: false; error: string } {
  const urlForChain = deps.rpcUrlForChain ?? rpcUrlForChain;
  const mainnetUrl = urlForChain(drill.chainId);

  if (drill.rehearsalRpcUrl) {
    if (mainnetUrl && normalizeUrl(drill.rehearsalRpcUrl) === normalizeUrl(mainnetUrl)) {
      return {
        ok: false,
        error:
          `rehearsal_rpc_url equals the configured main RPC for chain ${drill.chainId} — ` +
          'drills must rehearse on a fork or testnet, never the live chain',
      };
    }
    return { ok: true, url: drill.rehearsalRpcUrl };
  }

  // No explicit fork — rehearse against the Apothem testnet.
  const testnetUrl = urlForChain(51);
  if (!testnetUrl) {
    return { ok: false, error: 'no rehearsal RPC configured (set rehearsal_rpc_url or XDC_APOTHEM_RPC_URL)' };
  }
  if (mainnetUrl && normalizeUrl(testnetUrl) === normalizeUrl(mainnetUrl)) {
    return {
      ok: false,
      error: 'Apothem RPC resolves to the configured main RPC — refusing to rehearse on the live chain',
    };
  }
  return { ok: true, url: testnetUrl };
}

// ─────────────────────────────────────────────────────────────
// JSON-RPC helper — never throws
// ─────────────────────────────────────────────────────────────

/**
 * SECURITY (#965 wave 3 — reviewed, deliberately NOT converted to
 * guardedFetch): jsonRpcCall()'s rpcUrl argument, as called from
 * runSecurityDrill() below, is resolveRehearsalRpc()'s output —
 * ultimately drill.rehearsalRpcUrl, an admin-settable DB column
 * (skynet.security_response_drills.rehearsal_rpc_url) validated only as
 * z.string().url() at write time (app/api/v1/security-drills/route.ts).
 * That is exactly the "DB-sourced URL, fetched again later with no
 * resolve-time recheck" shape #965 exists to close everywhere else — see
 * lib/guarded-fetch.ts.
 *
 * It is NOT wrapped in guardedFetch() here because guardedFetch refuses
 * loopback/RFC1918/link-local targets, and THIS feature's entire purpose is
 * rehearsing a relayer call against a local anvil/hardhat fork — almost
 * always http://127.0.0.1:PORT (see __tests__/lib/security-drills.test.ts'
 * FORK_RPC) — i.e. precisely what that guard exists to block everywhere
 * else. Wrapping this call in the shared guard as-is would make every
 * legitimate drill run fail, not just malicious ones.
 *
 * Residual risk, accepted for now rather than silently ignored: running a
 * drill requires 'admin' auth (app/api/v1/security-drills/[id]/run/
 * route.ts), but within that trust boundary an admin — or a session token
 * stolen from one — can still set rehearsal_rpc_url to
 * http://169.254.169.254/... or another internal service and trigger a
 * run. This is not blind: block number, decoded revert reason, and gas
 * estimate are persisted to the drill row and returned via the API. A
 * narrower, PURPOSE-BUILT guard (block the cloud metadata address and
 * other specifically-hostile targets; keep loopback/RFC1918 allowed, since
 * those are the legitimate case here) would close this without breaking
 * the feature — but that is a new, separate function, not a change to
 * lib/guarded-fetch.ts's shared private-range-refusing semantics, and
 * writing it was left as a follow-up rather than done opportunistically in
 * this pass.
 */
const RPC_TIMEOUT_MS = 10_000;

function sanitizeError(err: unknown, maxLen = 300): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, maxLen);
}

export interface RpcOutcome {
  ok: boolean;
  result?: unknown;
  /** Message-only error (HTTP failure, malformed response). */
  error?: string;
  /** Full RPC error object when the node returned one (carries revert data). */
  rpcError?: { message: string; data?: unknown };
}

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
      const rpcErr =
        typeof data.error === 'object' && data.error !== null
          ? {
              message: sanitizeError(String((data.error as any).message ?? 'rpc_error')),
              data: (data.error as any).data,
            }
          : { message: sanitizeError(String(data.error)) };
      return { ok: false, rpcError: rpcErr };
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
// Drill execution
// ─────────────────────────────────────────────────────────────

type QueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>;

export interface DrillRunDeps {
  queryFn?: QueryFn;
  fetchImpl?: typeof fetch;
  rpcUrlForChain?: (chainId: number) => string | null;
}

export interface DrillRunResult {
  ok: boolean;
  status?: DrillStatus;
  error?: string;
  revertReason?: string | null;
  gasEstimate?: number | null;
  blockNumber?: number | null;
}

/**
 * Execute (or re-execute) a drill: simulate the exact relayer call via
 * eth_call against the rehearsal chain and persist the outcome. Never
 * throws. `executedBy` records who triggered the rehearsal for the audit
 * trail.
 */
export async function runSecurityDrill(
  drillId: number,
  executedBy: string,
  deps: DrillRunDeps = {}
): Promise<DrillRunResult> {
  const queryFn: QueryFn = deps.queryFn ?? query;
  const fetchImpl = deps.fetchImpl ?? fetch;

  let drill: SecurityDrill | null = null;
  try {
    const res = await queryFn(
      `SELECT ${SECURITY_DRILL_COLUMNS} FROM skynet.security_response_drills WHERE id = $1`,
      [drillId]
    );
    drill = res.rows[0] ? rowToDrill(res.rows[0]) : null;
  } catch (err: any) {
    if (err?.message?.includes('does not exist')) {
      return { ok: false, error: 'Migration 177 not applied — security_response_drills missing' };
    }
    logger.error('[SecurityDrill] failed to load drill',
      err instanceof Error ? err : new Error(String(err)), { drillId });
    return { ok: false, error: 'Failed to load drill' };
  }
  if (!drill) return { ok: false, error: 'Drill not found' };

  // Persist whatever outcome the rehearsal reaches — one code path.
  const finish = async (
    status: DrillStatus,
    fields: { revertReason?: string | null; gasEstimate?: number | null; blockNumber?: number | null; lastError?: string | null }
  ): Promise<DrillRunResult> => {
    try {
      await queryFn(
        `UPDATE skynet.security_response_drills
            SET status = $2,
                revert_reason = $3,
                gas_estimate = $4,
                block_number = $5,
                last_error = $6,
                executed_at = NOW(),
                executed_by = $7,
                run_count = run_count + 1,
                updated_at = NOW()
          WHERE id = $1`,
        [
          drillId,
          status,
          fields.revertReason ?? null,
          fields.gasEstimate ?? null,
          fields.blockNumber ?? null,
          fields.lastError ?? null,
          executedBy.slice(0, 120),
        ]
      );
    } catch (err: any) {
      logger.error('[SecurityDrill] failed to persist outcome',
        err instanceof Error ? err : new Error(String(err)), { drillId });
    }
    return { ok: status === 'passed', status, ...fields };
  };

  // Re-validate the stored row: drills can be hand-edited in the DB.
  let calldata: string;
  try {
    calldata = encodeDrillCalldata(drill.action, {
      address: drill.paramAddress,
      role: drill.paramRole,
    });
    if (!EVM_ADDRESS.test(drill.targetAddress) || !EVM_ADDRESS.test(drill.actorAddress)) {
      throw new Error('target_address and actor_address must be 0x + 40 hex chars');
    }
  } catch (err: any) {
    return finish('failed', { lastError: `invalid drill definition: ${sanitizeError(err)}` });
  }

  const rpc = resolveRehearsalRpc(drill, { rpcUrlForChain: deps.rpcUrlForChain });
  if (!rpc.ok) {
    return finish('failed', { lastError: rpc.error });
  }

  const tx = { from: drill.actorAddress, to: drill.targetAddress, data: calldata };

  // Rehearsal context: the fork/testnet tip the simulation ran against.
  const tip = await jsonRpcCall(rpc.url, 'eth_blockNumber', [], fetchImpl);
  const blockNumber = tip.ok ? parseHexBlockNumber(tip.result) : null;

  // Simulate the exact call FROM the relayer — auth gating is exercised.
  const call = await jsonRpcCall(rpc.url, 'eth_call', [tx, 'latest'], fetchImpl);
  if (!call.ok) {
    if (call.rpcError) {
      const decoded = decodeRevertReason(call.rpcError.data);
      const reason = decoded ?? call.rpcError.message;
      logger.warn('[SecurityDrill] rehearsal reverted', { drillId, reason: reason.slice(0, 200) });
      return finish('reverted', { revertReason: reason.slice(0, 500), blockNumber });
    }
    return finish('failed', { lastError: `eth_call failed: ${call.error}`, blockNumber });
  }

  // The call would succeed — estimate what the live tx would cost. A gas
  // estimation failure is tolerated (some nodes estimate poorly); the drill
  // still passes on the eth_call result.
  let gasEstimate: number | null = null;
  const gas = await jsonRpcCall(rpc.url, 'eth_estimateGas', [tx, 'latest'], fetchImpl);
  if (gas.ok && typeof gas.result === 'string' && /^0x[0-9a-fA-F]+$/.test(gas.result)) {
    const n = BigInt(gas.result);
    gasEstimate = n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : null;
  }

  logger.info('[SecurityDrill] rehearsal passed', { drillId, gasEstimate, blockNumber });
  return finish('passed', { gasEstimate, blockNumber });
}
