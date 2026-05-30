import { env } from './env';

export type XdcNetwork = 'mainnet' | 'apothem';

export function resolveNetwork(input?: string | null): XdcNetwork {
  const norm = (input ?? '').toLowerCase();
  if (norm === 'apothem' || norm === 'testnet' || norm === '51' || norm === '0x33') {
    return 'apothem';
  }
  return 'mainnet';
}

export function getRpcUrl(network?: string | null): string {
  if (resolveNetwork(network) === 'apothem') {
    return env.XDC_APOTHEM_RPC_URL;
  }
  return env.XDC_RPC_URL;
}
