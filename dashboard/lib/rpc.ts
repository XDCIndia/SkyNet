import { env } from './env';
import { chainIdForNetworkName, getChainConfig, DEFAULT_CHAIN_ID } from './chains';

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
  const cfg = getChainConfig(chainId);
  const url = cfg.rpcEnvKey
    ? (env as unknown as Record<string, string | undefined>)[cfg.rpcEnvKey]
    : undefined;
  if (url) return url;
  // #135: RPC_URL is canonical; XDC_RPC_URL is the deprecated fallback.
  return env.RPC_URL ?? env.XDC_RPC_URL;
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
  if (!cfg.rpcEnvKey) return null;
  const url = (env as unknown as Record<string, string | undefined>)[cfg.rpcEnvKey];
  return url || null;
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
