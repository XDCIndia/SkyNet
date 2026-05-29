export type XdcNetwork = 'mainnet' | 'apothem';

const MAINNET_DEFAULT = 'https://new.xdcrpc.com';
const APOTHEM_DEFAULT = 'https://apothem.xdcrpc.com';

export function resolveNetwork(input?: string | null): XdcNetwork {
  const norm = (input || '').toLowerCase();
  if (norm === 'apothem' || norm === 'testnet' || norm === '51' || norm === '0x33') {
    return 'apothem';
  }
  return 'mainnet';
}

export function getRpcUrl(network?: string | null): string {
  if (resolveNetwork(network) === 'apothem') {
    return process.env.XDC_APOTHEM_RPC_URL || APOTHEM_DEFAULT;
  }
  return process.env.XDC_RPC_URL || MAINNET_DEFAULT;
}
