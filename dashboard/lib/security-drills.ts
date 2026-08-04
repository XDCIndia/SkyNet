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
 * endpoint. Safety guards on the resolved URL (resolveRehearsalRpc, below):
 * (1) a drill NEVER runs when its resolved rehearsal URL equals the
 * configured main RPC for the drill's chain_id — "rehearsing" against
 * mainnet itself is exactly the accident this feature exists to prevent;
 * note eth_call never mutates state even there, but the guard keeps the
 * drill semantics honest: a green rehearsal must come from an isolated
 * chain. (2) #965 follow-up: an explicit rehearsal_rpc_url (admin-settable,
 * DB-sourced) is also refused when it targets the cloud metadata address,
 * the wider link-local range, or another private-network host beyond
 * loopback — see rehearsalTargetError, below. Loopback stays allowed: it is
 * this feature's actual, documented target.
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

// ─────────────────────────────────────────────────────────────
// Rehearsal target host guard (#965 follow-up)
//
// drill.rehearsalRpcUrl is an admin-settable DB column
// (skynet.security_response_drills.rehearsal_rpc_url) validated only as
// z.string().url() at write time (app/api/v1/security-drills/route.ts) —
// exactly the "DB-sourced URL, fetched later with no resolve-time recheck"
// shape #965 exists to close. It is deliberately NOT run through
// lib/guarded-fetch.ts: that guard refuses loopback/RFC1918/link-local
// targets outright, but this feature's entire purpose is rehearsing against
// a LOCAL anvil/hardhat fork — almost always http://127.0.0.1:PORT (see
// FORK_RPC in __tests__/lib/security-drills.test.ts). Wrapping this call in
// the shared guard as-is would fail every legitimate drill, not just
// malicious ones.
//
// So this is a narrower, purpose-built check instead:
//   - REFUSED: the cloud metadata address 169.254.169.254 and the wider
//     link-local range 169.254.0.0/16 it lives in — the target with real
//     consequences on a cloud host, and never a legitimate rehearsal target.
//   - REFUSED: other private/reserved ranges beyond loopback (10.0.0.0/8,
//     172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10 CGNAT, multicast/reserved).
//     The documented legitimate target is loopback on the SAME host running
//     this process; reaching some OTHER host's private address is not a
//     rehearsal, it's the SSRF pivot this guard exists to stop. A rehearsal
//     admin (or a hijacked admin session, since /run only requires 'admin'
//     auth) has no legitimate reason to point a drill at an internal
//     service on the private network.
//   - ALLOWED: loopback (127.0.0.0/8, ::1, localhost) — the feature's actual
//     use case — and ordinary public hostnames (e.g. a real Apothem/testnet
//     fork endpoint).
//
// IPv6 handling is intentionally minimal (loopback + link-local + ULA) to
// match the same residual-risk posture as the rest of this admin-gated,
// defense-in-depth guard — full DNS-rebinding protection is out of scope
// here for the same reason it's out of scope for guardedFetch's residual
// note (lib/guarded-fetch.ts).
// ─────────────────────────────────────────────────────────────

/** [network, prefixLength] ranges refused as rehearsal targets — everything
 *  private/reserved EXCEPT loopback, which this feature legitimately needs. */
const REFUSED_REHEARSAL_V4_RANGES: Array<[number, number]> = [
  [0x0a000000, 8],   // 10.0.0.0/8
  [0x64400000, 10],  // 100.64.0.0/10 CGNAT
  [0xa9fe0000, 16],  // 169.254.0.0/16 link-local, incl. cloud metadata 169.254.169.254
  [0xac100000, 12],  // 172.16.0.0/12
  [0xc0a80000, 16],  // 192.168.0.0/16
  [0xe0000000, 4],   // 224.0.0.0/4 multicast
  [0xf0000000, 4],   // 240.0.0.0/4 reserved
];

function parseIpv4Literal(host: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return null;
  let n = 0;
  for (let i = 1; i <= 4; i++) {
    const octet = parseInt(m[i] as string, 10);
    if (octet > 255) return null;
    n = n * 256 + octet;
  }
  return n >>> 0;
}

function isRefusedRehearsalIpv4(n: number): boolean {
  return REFUSED_REHEARSAL_V4_RANGES.some(([network, prefix]) => {
    const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
    return (n & mask) === (network & mask);
  });
}

function isRefusedRehearsalIpv6(host: string): boolean {
  const h = host.toLowerCase();
  const head = h.split(':')[0] ?? '';
  const first = parseInt(head || '0', 16);
  if (isNaN(first)) return false;
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA (private)
  return false;
}

/**
 * Returns a human-readable refusal reason when `raw` is not a safe rehearsal
 * target, or null when it is acceptable. See the header comment above for
 * exactly what is blocked and why loopback stays allowed.
 */
export function rehearsalTargetError(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return 'rehearsal_rpc_url is not a valid URL';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return `unsupported protocol "${url.protocol}" on rehearsal_rpc_url — only http/https allowed`;
  }

  let host = url.hostname;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  while (host.endsWith('.')) host = host.slice(0, -1);
  const lower = host.toLowerCase();

  // Loopback — the legitimate target for this feature. Allowed.
  if (lower === 'localhost' || lower.endsWith('.localhost') || lower === '::1') return null;

  const v4 = parseIpv4Literal(host);
  if (v4 !== null) {
    if (((v4 & 0xff000000) >>> 0) === 0x7f000000) return null; // 127.0.0.0/8 loopback
    if (isRefusedRehearsalIpv4(v4)) {
      return `rehearsal_rpc_url targets a private/link-local/reserved address (${host}) — refused; drills must rehearse against loopback or a public endpoint, not an internal host`;
    }
    return null;
  }

  if (host.includes(':') && isRefusedRehearsalIpv6(host)) {
    return `rehearsal_rpc_url targets a private/link-local address (${host}) — refused; drills must rehearse against loopback or a public endpoint, not an internal host`;
  }

  return null;
}

/**
 * Resolve the RPC URL the drill rehearses against. Never returns the
 * configured main RPC for the drill's chain_id: an explicit fork URL that
 * points at mainnet, or Apothem resolution accidentally returning it, is
 * refused — a rehearsal must run on an isolated chain. Also refuses an
 * explicit fork URL that targets the cloud metadata address or another
 * private network host beyond loopback (see rehearsalTargetError above);
 * the resolved Apothem/testnet fallback is operator/env-configured, not
 * admin-writable, so it is not re-screened here.
 */
export function resolveRehearsalRpc(
  drill: Pick<SecurityDrill, 'chainId' | 'rehearsalRpcUrl'>,
  deps: { rpcUrlForChain?: (chainId: number) => string | null } = {}
): { ok: true; url: string } | { ok: false; error: string } {
  const urlForChain = deps.rpcUrlForChain ?? rpcUrlForChain;
  const mainnetUrl = urlForChain(drill.chainId);

  if (drill.rehearsalRpcUrl) {
    const targetError = rehearsalTargetError(drill.rehearsalRpcUrl);
    if (targetError) {
      return { ok: false, error: targetError };
    }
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
 * SECURITY (#965 — reviewed, deliberately NOT converted to guardedFetch):
 * jsonRpcCall()'s rpcUrl argument, as called from runSecurityDrill() below,
 * is resolveRehearsalRpc()'s output — ultimately drill.rehearsalRpcUrl, an
 * admin-settable DB column (skynet.security_response_drills.rehearsal_rpc_url)
 * validated only as z.string().url() at write time
 * (app/api/v1/security-drills/route.ts). That is exactly the "DB-sourced
 * URL, fetched again later with no resolve-time recheck" shape #965 exists
 * to close everywhere else — see lib/guarded-fetch.ts.
 *
 * It is NOT wrapped in guardedFetch() here because guardedFetch refuses
 * loopback/RFC1918/link-local targets, and THIS feature's entire purpose is
 * rehearsing a relayer call against a local anvil/hardhat fork — almost
 * always http://127.0.0.1:PORT (see __tests__/lib/security-drills.test.ts'
 * FORK_RPC) — i.e. precisely what that guard exists to block everywhere
 * else. Wrapping this call in the shared guard as-is would make every
 * legitimate drill run fail, not just malicious ones.
 *
 * Instead, resolveRehearsalRpc() (above) runs rehearsalTargetError() against
 * any explicit rehearsal_rpc_url BEFORE it ever reaches this function: the
 * cloud metadata address, the wider link-local range, and other private
 * network ranges beyond loopback are refused there, while loopback (the
 * legitimate case) is allowed through. jsonRpcCall() itself never receives
 * an unscreened URL because runSecurityDrill() returns on resolveRehearsalRpc's
 * `ok: false` before making any RPC call.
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
