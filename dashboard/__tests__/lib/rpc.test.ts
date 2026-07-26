import { describe, it, expect } from 'vitest';
import { getRpcUrl, rpcUrlForChain, resolveNetwork } from '@/lib/rpc';

describe('rpc resolution via chain registry (#495)', () => {
  it('resolves apothem aliases to the apothem endpoint', () => {
    expect(resolveNetwork('apothem')).toBe('apothem');
    expect(resolveNetwork('testnet')).toBe('apothem');
    expect(resolveNetwork('51')).toBe('apothem');
    expect(resolveNetwork('0x33')).toBe('apothem');
    expect(getRpcUrl('apothem')).toBe(rpcUrlForChain(51));
  });

  it('defaults unknown/missing networks to the default chain endpoint', () => {
    expect(getRpcUrl(undefined)).toBe(rpcUrlForChain(50));
    expect(getRpcUrl('mainnet')).toBe(rpcUrlForChain(50));
  });

  it('chains without an env-configured RPC fall back to the default endpoint', () => {
    // devnet has rpcEnvKey '' in the registry; unknown chains likewise.
    expect(rpcUrlForChain(5151)).toBe(rpcUrlForChain(50));
    expect(rpcUrlForChain(999999)).toBe(rpcUrlForChain(50));
  });

  it('never throws and always returns a non-empty URL', () => {
    for (const input of [undefined, null, '', 'mainnet', 'apothem', 'devnet', 'bogus', '12345']) {
      const url = getRpcUrl(input);
      expect(typeof url).toBe('string');
      expect(url.length).toBeGreaterThan(0);
    }
  });
});
