import { describe, it, expect } from 'vitest';
import {
  getChainConfig,
  listChains,
  chainIdForNetworkName,
  chainLabel,
  DEFAULT_CHAIN_ID,
} from '@/lib/chains';

describe('chain registry (#495)', () => {
  it('has explicit entries for mainnet, apothem and devnet', () => {
    const ids = listChains().map((c) => c.chainId);
    expect(ids).toEqual(expect.arrayContaining([50, 51, 5151]));
  });

  it('mainnet config matches the previously hardcoded values', () => {
    const cfg = getChainConfig(50);
    expect(cfg).toMatchObject({
      chainId: 50,
      network: 'mainnet',
      name: 'XDC Mainnet',
      rpcEnvKey: 'XDC_RPC_URL',
      epochLength: 900,
      quorum: 73,
      masternodeCount: 108,
    });
    expect(cfg.explorerBaseUrl).toBeTruthy();
    expect(cfg.features.xdpos).toBe(true);
  });

  it('apothem config matches the previously hardcoded values', () => {
    const cfg = getChainConfig(51);
    expect(cfg).toMatchObject({
      chainId: 51,
      network: 'apothem',
      name: 'XDC Apothem',
      rpcEnvKey: 'XDC_APOTHEM_RPC_URL',
      epochLength: 900,
      quorum: 73,
      masternodeCount: 108,
    });
  });

  it('quorum is the 2/3-of-masternodes supermajority for known chains', () => {
    for (const cfg of listChains()) {
      expect(cfg.quorum).toBe(Math.floor((2 * cfg.masternodeCount) / 3) + 1);
    }
  });

  it('unknown chains fall back to sane defaults — no allowlist, never throws', () => {
    const cfg = getChainConfig(999999);
    expect(cfg.chainId).toBe(999999);
    expect(cfg.epochLength).toBe(900);
    expect(cfg.quorum).toBe(73);
    expect(cfg.masternodeCount).toBe(108);
    expect(cfg.rpcEnvKey).toBe('');
    expect(cfg.explorerBaseUrl).toBeNull();
    expect(cfg.features.explorer).toBe(false);
  });

  it('chainLabel renders registry names and falls back for unknown chains', () => {
    expect(chainLabel(50)).toBe('XDC Mainnet');
    expect(chainLabel(51)).toBe('XDC Apothem');
    expect(chainLabel(5151)).toBe('XDC Devnet');
    expect(chainLabel(12345)).toBe('Network 12345');
  });

  it('DEFAULT_CHAIN_ID is mainnet', () => {
    expect(DEFAULT_CHAIN_ID).toBe(50);
  });
});

describe('chainIdForNetworkName (#495)', () => {
  it('maps known network names', () => {
    expect(chainIdForNetworkName('mainnet')).toBe(50);
    expect(chainIdForNetworkName('apothem')).toBe(51);
    expect(chainIdForNetworkName('devnet')).toBe(5151);
  });

  it('is case/whitespace tolerant', () => {
    expect(chainIdForNetworkName(' Mainnet ')).toBe(50);
    expect(chainIdForNetworkName('APOTHEM')).toBe(51);
  });

  it('parses numeric strings for chains without registry entries', () => {
    expect(chainIdForNetworkName('50')).toBe(50);
    expect(chainIdForNetworkName('999999')).toBe(999999);
  });

  it('returns undefined for unknown networks — never guesses a chain', () => {
    expect(chainIdForNetworkName('resoak')).toBeUndefined();
    expect(chainIdForNetworkName('docker')).toBeUndefined();
    expect(chainIdForNetworkName('')).toBeUndefined();
    expect(chainIdForNetworkName(null)).toBeUndefined();
    expect(chainIdForNetworkName(undefined)).toBeUndefined();
  });
});
