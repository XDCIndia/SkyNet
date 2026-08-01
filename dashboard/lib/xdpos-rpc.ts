/**
 * Shared low-level XDPoS JSON-RPC caller + measured network-config fetch
 * (#941, extracted for #946).
 *
 * Originally lived only inside app/api/v1/stats/xdpos-panel/route.ts. #946
 * needs the SAME measured block period (`XDPoS_networkInformation`'s
 * `ConsensusConfigs.period`) for chains 50/51 from a SECOND route
 * (app/api/v1/stats/observed-producers/route.ts, the fleet-wide batch route
 * that feeds every chain's sealing determination) — rather than duplicate
 * `callXdposRpc`'s URL-resolution/timeout/error-shape logic a second time,
 * this module is the one place both routes import it from.
 *
 * `chainSpecificRpcUrl()`, never `getRpcUrl()` — the latter silently falls
 * back to mainnet for any chain without its own rpcEnvKey (#826), which
 * would misattribute another chain's consensus state (here: sealing) to
 * this one — the worst possible version of that bug for this data.
 */
import { chainSpecificRpcUrl } from './rpc';
import { withCacheMem } from './cache';
import { unmeasured, type Measured } from './measured-contract';
import { networkConsensusConfigFromRpcResult, type NetworkConsensusConfig } from './xdpos-panel';

export const XDPOS_RPC_TIMEOUT_MS = 2_500;

/** Whether this chain has its own configured RPC endpoint at all — a cheap,
 *  env-value-free check so chains with none never even attempt a fetch
 *  chainSpecificRpcUrl() would refuse anyway. */
export function hasConfiguredRpc(chainId: number): boolean {
  return chainSpecificRpcUrl(chainId) !== null;
}

export async function callXdposRpc(
  chainId: number,
  method: string,
  params: unknown[],
  timeoutMs: number = XDPOS_RPC_TIMEOUT_MS
): Promise<{ ok: true; result: unknown } | { ok: false; reason: string }> {
  const rpcUrl = chainSpecificRpcUrl(chainId);
  if (!rpcUrl) {
    return {
      ok: false,
      reason: `Chain ${chainId} has no dedicated RPC endpoint configured (chainSpecificRpcUrl returned null) — cannot measure ${method}.`,
    };
  }

  let response: Response;
  try {
    response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err: any) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return {
      ok: false,
      reason: timedOut
        ? `Chain ${chainId}'s RPC endpoint did not respond to ${method} within ${timeoutMs}ms.`
        : `Chain ${chainId}'s RPC request for ${method} failed: ${err?.message ?? String(err)}.`,
    };
  }

  if (!response.ok) {
    return { ok: false, reason: `Chain ${chainId}'s RPC endpoint responded with HTTP ${response.status} to ${method}.` };
  }

  let json: any;
  try {
    json = await response.json();
  } catch {
    return { ok: false, reason: `Chain ${chainId}'s RPC endpoint returned a non-JSON response to ${method}.` };
  }

  if (json?.error) {
    return {
      ok: false,
      reason: `Chain ${chainId}'s RPC endpoint returned a JSON-RPC error for ${method}: ${json.error.message ?? 'unknown error'}.`,
    };
  }

  return { ok: true, result: json?.result };
}

// Consensus config (epochLength/period) is effectively static per chain
// (changes only on a hardfork) — a much longer TTL than the live-quorum/
// missed-rounds fetches, deliberate not an oversight.
const NETWORK_INFO_CACHE_TTL_MS = 300_000;

async function fetchNetworkConsensusConfigUncached(chainId: number): Promise<Measured<NetworkConsensusConfig>> {
  const call = await callXdposRpc(chainId, 'XDPoS_networkInformation', [], XDPOS_RPC_TIMEOUT_MS);
  if (!call.ok) return unmeasured<NetworkConsensusConfig>(call.reason);
  return networkConsensusConfigFromRpcResult(chainId, call.result as any);
}

/** Cached wrapper — long TTL (NETWORK_INFO_CACHE_TTL_MS), consensus config
 *  essentially never changes outside a hardfork. Shared cache key/prefix
 *  with the pre-#946 xdpos-panel route (`xdpos-network-info:`) — same data,
 *  same cache, never fetched twice for the same chain within the TTL
 *  regardless of which route asked first. */
export function getNetworkConsensusConfig(chainId: number): Promise<Measured<NetworkConsensusConfig>> {
  return withCacheMem(`xdpos-network-info:${chainId}`, NETWORK_INFO_CACHE_TTL_MS, () =>
    fetchNetworkConsensusConfigUncached(chainId)
  );
}
