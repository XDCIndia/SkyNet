import { describe, it, expect } from 'vitest';
import {
  getChainConfig,
  listChains,
  chainIdForNetworkName,
  chainLabel,
  DEFAULT_CHAIN_ID,
  FAVOURITE_CHAIN_IDS,
  isFavouriteChain,
  byFavouriteThenId,
  sortChainIdsByFavourite,
  hasRegistryEntry,
  hasVerifiedConstants,
  HIDDEN_CHAIN_IDS,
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
      // #1192: net2030 publishes ceil(2/3 x seated) = 4 of 6 (see CEIL_QUORUM_CHAIN_IDS).
      const expected = cfg.chainId === 2030
        ? Math.ceil((2 * cfg.masternodeCount) / 3)
        : Math.floor((2 * cfg.masternodeCount) / 3) + 1;
      expect(cfg.quorum).toBe(expected);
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

  it('hasRegistryEntry (#913 phase 2) is true only for chains with an explicit REGISTRY object', () => {
    expect(hasRegistryEntry(50)).toBe(true);
    expect(hasRegistryEntry(51)).toBe(true);
    expect(hasRegistryEntry(5151)).toBe(true);
    expect(hasRegistryEntry(5052)).toBe(true);
    expect(hasRegistryEntry(34093)).toBe(false); // retired from the registry
  });

  it('hasRegistryEntry is false for chain 20931 and any other unlisted chain', () => {
    // #913 phase 2: chain 20931 has no registry entry — its epochLength,
    // masternodeCount and quorum are the fallbackConfig() guesses, which
    // callers must label "assumed default", never "registry".
    expect(hasRegistryEntry(20931)).toBe(false);
    expect(hasRegistryEntry(999999)).toBe(false);
  });

  it('5052 has a registry entry so it is no longer indistinguishable from an unknown chain', () => {
    const cfg = getChainConfig(5052);
    expect(cfg.chainId).toBe(5052);
    expect(cfg.name).toBe('XDC QNet 5052');
    expect(cfg.rpcEnvKey).toBe('');
    expect(cfg.constantsVerified).toBeUndefined();
    expect(cfg.favourite).toBe(true);
    // No fabricated branding — honest fallback-style name/explorer rather
    // than a guess that could be wrong.
    expect(cfg.explorerBaseUrl).toBeNull();
  });

  describe('hasVerifiedConstants (#913 phase 2 — registry vs. confirmed-for-this-chain)', () => {
    it('is true only for chain 50, whose 108-masternode registry values were live-confirmed', () => {
      expect(hasVerifiedConstants(50)).toBe(true);
    });

    it('is false for 51 despite Apothem being a real public network — its registry masternodeCount (108) does not match Apothem\'s own live masternode set', () => {
      expect(hasVerifiedConstants(51)).toBe(false);
    });

    it('is false for 5151 and 34093 (registry entries copied from mainnet, no endpoint to check them against)', () => {
      expect(hasVerifiedConstants(5151)).toBe(false);
      expect(hasVerifiedConstants(34093)).toBe(false);
    });

    it('34093 does NOT report as verified — the exact defect the adversarial pass over #913 found', () => {
      expect(hasVerifiedConstants(34093)).toBe(false);
      expect(getChainConfig(34093).constantsVerified).not.toBe(true);
    });

    it('is false for chains with no registry entry at all', () => {
      expect(hasVerifiedConstants(20931)).toBe(false);
      expect(hasVerifiedConstants(999999)).toBe(false);
    });
  });
});

describe('retired chains', () => {
  it('2030, 2040 and 34093 have no registry entry and are listed as hidden', () => {
    for (const id of HIDDEN_CHAIN_IDS) expect(hasRegistryEntry(id)).toBe(false);
    expect([...HIDDEN_CHAIN_IDS]).toEqual([2030, 2040, 34093]);
  });
  it('hegota-devnet-0 (705632405) is registered as a non-XDPoS Ethereum devnet, not a favourite', () => {
    const cfg = getChainConfig(705632405);
    expect(cfg.chainId).toBe(705632405);
    expect(cfg.name).toBe('Ethereum Hegota Devnet 0');
    expect(cfg.symbol).toBe('ETH');
    expect(cfg.features.xdpos).toBe(false);
    expect(cfg.specUrl).toBe('https://notes.ethereum.org/@ethpandaops/hegota-devnet-0');
    expect(hasRegistryEntry(705632405)).toBe(true);
    expect(isFavouriteChain(705632405)).toBe(false);
  });

  it('5060 is registered under the QNet name pattern, not a favourite', () => {
    const cfg = getChainConfig(5060);
    expect(cfg.chainId).toBe(5060);
    expect(cfg.name).toBe('XDC QNet 5060');
    expect(hasRegistryEntry(5060)).toBe(true);
    expect(isFavouriteChain(5060)).toBe(false);
  });

  it('5061 is registered under the QNet name pattern, not a favourite', () => {
    const cfg = getChainConfig(5061);
    expect(cfg.chainId).toBe(5061);
    expect(cfg.name).toBe('XDC QNet 5061');
    expect(hasRegistryEntry(5061)).toBe(true);
    expect(isFavouriteChain(5061)).toBe(false);
  });

  it('devnets 5052-5055 are registered favourites without an RPC', () => {
    for (const id of [5052, 5053, 5054, 5055]) {
      const c = getChainConfig(id);
      expect(c).toMatchObject({ name: `XDC QNet ${id}`, network: `chain-${id}`, rpcEnvKey: '', favourite: true });
    }
  });
});

describe('favourites are presentation-only (#826)', () => {
  it('the favourites are exactly 50, 51, 5051-5055, 5151, 701522068, 708091750', () => {
    expect([...FAVOURITE_CHAIN_IDS].sort((a, b) => a - b)).toEqual([50, 51, 5051, 5052, 5053, 5054, 5055, 5151, 701522068, 708091750].sort((a, b) => a - b));
  });

  it('isFavouriteChain is true only for the pinned set', () => {
    expect(isFavouriteChain(50)).toBe(true);
    expect(isFavouriteChain(51)).toBe(true);
    expect(isFavouriteChain(5151)).toBe(true);
    expect(isFavouriteChain(5052)).toBe(true);
    expect(isFavouriteChain(123414)).toBe(false);
    expect(isFavouriteChain(9999999)).toBe(false);
  });

  it('an unknown/novel chain id still resolves a full, non-throwing config — never gated', () => {
    // Issue #826: a brand-new chain id that has never been seen before must
    // still be admitted and rendered, only without favourite/branding perks.
    const novel = 777123456;
    expect(() => getChainConfig(novel)).not.toThrow();
    const cfg = getChainConfig(novel);
    expect(cfg.chainId).toBe(novel);
    expect(cfg.favourite).toBe(false);
    expect(cfg.features.xdpos).toBe(true); // still gets sane XDPoS defaults
  });

  it('byFavouriteThenId sorts favourites first, then ascending id — never drops a chain', () => {
    const ids = [123414, 51, 20118, 50, 9999999, 5052, 20250, 5151];
    const sorted = sortChainIdsByFavourite(ids);
    // All input ids survive the sort — favourites never exclude anything.
    expect(sorted).toHaveLength(ids.length);
    expect(new Set(sorted)).toEqual(new Set(ids));
    // Favourites (in ascending id order) come first...
    expect(sorted.slice(0, 4)).toEqual([50, 51, 5052, 5151]);
    // ...then every non-favourite chain, also ascending.
    expect(sorted.slice(4)).toEqual([20118, 20250, 123414, 9999999]);
  });

  it('byFavouriteThenId never excludes a chain id from a sort', () => {
    const ids = [5, 50, 999999999];
    expect([...ids].sort(byFavouriteThenId)).toHaveLength(3);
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

describe('chainLabelWithId', () => {
  it('does not repeat the id when the name already contains it', async () => {
    const { chainLabelWithId, chainLabel } = await import('@/lib/chains');
    expect(chainLabelWithId(5052)).toBe('XDC QNet 5052');
    expect(chainLabelWithId(50)).toBe(`${chainLabel(50)} · 50`);
  });
});
