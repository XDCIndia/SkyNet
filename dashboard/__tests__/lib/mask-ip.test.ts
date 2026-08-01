import { describe, it, expect } from 'vitest';
import { buildMaskedKeyedMap, maskEmbeddedIps, maskPublicIp } from '@/lib/mask-ip';

describe('maskPublicIp (R9)', () => {
  it('blanks the last IPv4 octet', () => {
    expect(maskPublicIp('203.0.113.47')).toBe('203.0.113.x');
    expect(maskPublicIp('44.1.2.3')).toBe('44.1.2.x');
  });

  it('masks IPv4-mapped IPv6 by its dotted tail', () => {
    expect(maskPublicIp('::ffff:203.0.113.47')).toBe('::ffff:203.0.113.x');
  });

  it('keeps only the first two IPv6 groups', () => {
    expect(maskPublicIp('2001:db8:85a3::8a2e:370:7334')).toBe('2001:db8::');
    expect(maskPublicIp('2a01:4f9:c010:1234::1')).toBe('2a01:4f9::');
  });

  it('passes through null/empty', () => {
    expect(maskPublicIp(null)).toBeNull();
    expect(maskPublicIp('')).toBe('');
  });

  it('never leaves a full dotted-quad tail unmasked', () => {
    for (const ip of ['1.2.3.4', '10.0.0.255', '::ffff:8.8.8.8']) {
      expect(maskPublicIp(ip)).not.toBe(ip);
      expect(maskPublicIp(ip)).not.toMatch(/\.\d{1,3}$/);
    }
  });

  it('leaves non-IP hostnames untouched (nothing meaningful to mask)', () => {
    expect(maskPublicIp('local-geth-mc')).toBe('local-geth-mc');
  });
});

describe('maskEmbeddedIps (R10)', () => {
  it('masks IPv4 literals embedded in node names', () => {
    expect(maskEmbeddedIps('geth-apothem-167.235.13.113')).toBe('geth-apothem-167.235.13.x');
  });

  it('masks multiple occurrences and preserves surrounding text', () => {
    expect(maskEmbeddedIps('node 10.0.0.1 backup 10.0.0.2')).toBe('node 10.0.0.x backup 10.0.0.x');
  });

  it('leaves IP-free names untouched', () => {
    expect(maskEmbeddedIps('xdclabs-v12-reth-follow')).toBe('xdclabs-v12-reth-follow');
  });

  it('does not mangle version-like numbers', () => {
    expect(maskEmbeddedIps('Geth/v1.13.14-stable/linux')).toBe('Geth/v1.13.14-stable/linux');
  });
});

// #957/#958 — the shared dual-keying + collision guard used by both
// app/api/v1/stats/node-advancement/route.ts and
// app/api/v1/stats/node-baselines/route.ts.
describe('buildMaskedKeyedMap (#957/#958)', () => {
  it('keys a row with an embedded IPv4 under both its raw and masked name', () => {
    const map = buildMaskedKeyedMap([
      { chainId: 50, name: 'geth-mainnet-167.235.13.113', value: 42 },
    ]);
    expect(map['50:geth-mainnet-167.235.13.113']).toBe(42);
    expect(map['50:geth-mainnet-167.235.13.x']).toBe(42);
    expect(Object.keys(map).sort()).toEqual(
      ['50:geth-mainnet-167.235.13.113', '50:geth-mainnet-167.235.13.x'].sort()
    );
  });

  it('does not add a redundant masked entry when masking is a no-op', () => {
    const map = buildMaskedKeyedMap([{ chainId: 51, name: 'erigon-apothem', value: 1 }]);
    expect(Object.keys(map)).toEqual(['51:erigon-apothem']);
  });

  it('drops both keys — never merges — when two distinct raw names mask to the same key', () => {
    const map = buildMaskedKeyedMap([
      { chainId: 51, name: 'geth-apothem-167.235.13.113', value: 'a' },
      { chainId: 51, name: 'geth-apothem-167.235.13.9', value: 'b' },
    ]);
    expect(map['51:geth-apothem-167.235.13.x']).toBeUndefined();
    expect(map['51:geth-apothem-167.235.13.113']).toBe('a');
    expect(map['51:geth-apothem-167.235.13.9']).toBe('b');
  });

  it('drops a masked key that collides with a different row\'s raw name', () => {
    const map = buildMaskedKeyedMap([
      { chainId: 50, name: 'geth-mainnet-167.235.13.x', value: 'raw-literal' },
      { chainId: 50, name: 'geth-mainnet-167.235.13.113', value: 'masks-to-collision' },
    ]);
    expect(map['50:geth-mainnet-167.235.13.x']).toBeUndefined();
    expect(map['50:geth-mainnet-167.235.13.113']).toBe('masks-to-collision');
  });

  it('returns an empty map for no rows', () => {
    expect(buildMaskedKeyedMap([])).toEqual({});
  });
});
