import { env } from './env';
import { parseUrlList, withFailover } from './rpc-endpoint-pool';
import { getNodeRpcBreaker } from './outbound-breakers';
import { CircuitState } from './circuit-breaker';
import { guardedFetch } from './guarded-fetch';
import { chainIdForNetworkName, dynamicRpcUrl, getChainConfig, DEFAULT_CHAIN_ID } from './chains';

export type XdcNetwork = 'mainnet' | 'apothem';

export function resolveNetwork(input?: string | null): XdcNetwork {
  const norm = (input ?? '').toLowerCase();
  if (norm === 'apothem' || norm === 'testnet' || norm === '51' || norm === '0x33') {
    return 'apothem';
  }
  return 'mainnet';
}

/**
 * Primary RPC URL for a chain id, resolved through the chain registry (#495).
 * Falls back to the default chain's endpoint when the chain has no
 * env-configured RPC (registry rpcEnvKey is '' or the var is unset).
 */
export function rpcUrlForChain(chainId: number): string {
  // #1142: env values may be a comma-separated list; single-URL callers get the primary.
  const raw = rpcUrlRawForChain(chainId);
  return parseUrlList(raw)[0] ?? raw;
}

function rpcUrlRawForChain(chainId: number): string {
  const cfg = getChainConfig(chainId);
  const url = cfg.rpcEnvKey
    ? (env as unknown as Record<string, string | undefined>)[cfg.rpcEnvKey]
    : undefined;
  if (url) return url;
  // #135: RPC_URL is canonical; XDC_RPC_URL is the deprecated fallback.
  return env.RPC_URL ?? env.XDC_RPC_URL;
}

/** Every configured endpoint for a chain (#1142), config order, http(s) only. */
export function rpcUrlsForChain(chainId: number): string[] {
  return parseUrlList(rpcUrlRawForChain(chainId));
}

/**
 * JSON-RPC call with failover across the chain's endpoints (#1142). Each URL
 * keeps its own circuit breaker. Transport errors, timeouts and non-JSON
 * bodies fail over; a well-formed JSON-RPC error does not (app-level result).
 * `guarded` routes every attempt through guardedFetch (#965 SSRF guard).
 */
export async function rpcCallForChain(
  chainId: number,
  method: string,
  params: unknown[] = [],
  opts: { guarded?: boolean; timeoutMs?: number; fetchImpl?: typeof fetch } = {}
): Promise<unknown> {
  const { guarded = false, timeoutMs = 5000, fetchImpl = fetch } = opts;
  const data = await withFailover(
    rpcUrlsForChain(chainId),
    (url) =>
      getNodeRpcBreaker(url).execute(async () => {
        const init = {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', method, params, id: 1 }),
          signal: AbortSignal.timeout(timeoutMs),
        };
        const res = guarded
          ? await guardedFetch(url, { ...init, context: `RPC ${method}` })
          : await fetchImpl(url, init);
        return (await res.json()) as { result?: unknown; error?: { message?: string } };
      }),
    { key: chainId, isOpen: (u) => getNodeRpcBreaker(u).getState() === CircuitState.OPEN }
  );
  if (data.error) throw new Error(`RPC ${method} error: ${data.error.message ?? 'unknown'}`);
  return data.result;
}

/**
 * The RPC endpoint configured **specifically** for this chain, or null when the
 * chain has none — deliberately WITHOUT rpcUrlForChain()'s mainnet fallback.
 *
 * Only chains 50 and 51 carry an rpcEnvKey; every other chain resolves through
 * that fallback to env.RPC_URL, i.e. XDC MAINNET. That is correct for "give me
 * some endpoint to talk to" but catastrophic for "what is THIS chain's height":
 * #826 rerouted the per-chain tip probe onto rpcUrlForChain(), which then asked
 * mainnet for every unconfigured chain and got ~105.4M back. Chain 5151, whose
 * own tip is ~288,984, was reported 0.27% synced (288984/105433000) when its
 * nodes were actually at the chain head — and 5151 is the largest chain in the
 * fleet at 52 nodes.
 *
 * Callers that need a chain's own height must use this and treat null as "no
 * authoritative source", falling back to the fleet's max height FOR THAT CHAIN
 * rather than to another chain's endpoint.
 */
export function chainSpecificRpcUrl(chainId: number): string | null {
  const cfg = getChainConfig(chainId);
  const url = cfg.rpcEnvKey ? (env as unknown as Record<string, string | undefined>)[cfg.rpcEnvKey] : undefined;
  // #1327: a chain that declares a referenceRpcUrl uses it when its env var is unset;
  // QNet chains fall back to their public https://<id>.xone.sh RPC.
  return (url && (parseUrlList(url)[0] ?? url)) || (cfg.rpcEnvKey ? cfg.referenceRpcUrl : undefined) || dynamicRpcUrl(chainId);
}

export function getRpcUrl(network?: string | null): string {
  // 'testnet'/'0x33' aliases resolve via resolveNetwork; everything else goes
  // through the registry name map, defaulting to the mainnet chain id.
  const chainId =
    resolveNetwork(network) === 'apothem'
      ? 51
      : chainIdForNetworkName(network) ?? DEFAULT_CHAIN_ID;
  return rpcUrlForChain(chainId);
}
