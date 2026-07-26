import { describe, it, expect } from 'vitest';
import { maskEmbeddedIps, maskPublicIp } from '@/lib/mask-ip';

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
