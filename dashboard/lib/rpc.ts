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

export function getRpcUrl(network?: string | null): string {
  // 'testnet'/'0x33' aliases resolve via resolveNetwork; everything else goes
  // through the registry name map, defaulting to the mainnet chain id.
  const chainId =
    resolveNetwork(network) === 'apothem'
      ? 51
      : chainIdForNetworkName(network) ?? DEFAULT_CHAIN_ID;
  return rpcUrlForChain(chainId);
}
