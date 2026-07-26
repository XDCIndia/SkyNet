/**
 * Unit tests for hosting provider normalization (issue #644).
 */

import { describe, it, expect } from 'vitest';
import {
  asnKey,
  normalizeHostingProvider,
  parseAsnString,
  providerDisplayKey,
} from '@/lib/hosting-providers';

describe('parseAsnString (#644)', () => {
  it('parses "AS<number> <name>" strings', () => {
    expect(parseAsnString('AS15169 Google LLC')).toEqual({ asn: 15169, name: 'Google LLC' });
    expect(parseAsnString('AS24940 Hetzner Online GmbH')).toEqual({
      asn: 24940,
      name: 'Hetzner Online GmbH',
    });
  });

  it('parses bare AS numbers', () => {
    expect(parseAsnString('AS16509')).toEqual({ asn: 16509, name: null });
    expect(parseAsnString('as8075')).toEqual({ asn: 8075, name: null });
  });

  it('handles empty and non-AS input', () => {
    expect(parseAsnString(null)).toEqual({ asn: null, name: null });
    expect(parseAsnString('')).toEqual({ asn: null, name: null });
    expect(parseAsnString('  ')).toEqual({ asn: null, name: null });
    expect(parseAsnString('Hetzner Online GmbH')).toEqual({
      asn: null,
      name: 'Hetzner Online GmbH',
    });
  });
});

describe('normalizeHostingProvider (#644)', () => {
  it('maps known ASNs to canonical providers', () => {
    expect(normalizeHostingProvider({ asn: 16509 })).toBe('Amazon AWS');
    expect(normalizeHostingProvider({ asn: 14618 })).toBe('Amazon AWS');
    expect(normalizeHostingProvider({ asn: 15169 })).toBe('Google Cloud');
    expect(normalizeHostingProvider({ asn: 8075 })).toBe('Microsoft Azure');
    expect(normalizeHostingProvider({ asn: 24940 })).toBe('Hetzner');
    expect(normalizeHostingProvider({ asn: 16276 })).toBe('OVHcloud');
    expect(normalizeHostingProvider({ asn: 14061 })).toBe('DigitalOcean');
    expect(normalizeHostingProvider({ asn: 20473 })).toBe('Vultr');
    expect(normalizeHostingProvider({ asn: 51167 })).toBe('Contabo');
    expect(normalizeHostingProvider({ asn: 63949 })).toBe('Akamai (Linode)');
    expect(normalizeHostingProvider({ asn: 31898 })).toBe('Oracle Cloud');
    expect(normalizeHostingProvider({ asn: 45102 })).toBe('Alibaba Cloud');
  });

  it('ASN mapping wins over name matching', () => {
    // AS16509 with an unusual org string still buckets as Amazon AWS.
    expect(normalizeHostingProvider({ asn: 16509, org: 'AMAZON-02, US' })).toBe('Amazon AWS');
  });

  it('falls back to name matching for unknown ASNs', () => {
    expect(normalizeHostingProvider({ asn: 1, asnName: 'HETZNER-AS, DE' })).toBe('Hetzner');
    expect(normalizeHostingProvider({ asnName: 'Amazon Data Services' })).toBe('Amazon AWS');
    expect(normalizeHostingProvider({ isp: 'DigitalOcean, LLC' })).toBe('DigitalOcean');
    expect(normalizeHostingProvider({ org: 'OVH SAS' })).toBe('OVHcloud');
    expect(normalizeHostingProvider({ asnName: 'M247 Ltd' })).toBe('M247');
  });

  it('returns null for non-hosting networks and empty input', () => {
    expect(normalizeHostingProvider({ asn: 4134, asnName: 'CHINANET-BACKBONE' })).toBeNull();
    expect(normalizeHostingProvider({ asnName: 'Comcast Cable Communications' })).toBeNull();
    expect(normalizeHostingProvider({})).toBeNull();
    expect(normalizeHostingProvider({ asn: null, asnName: null })).toBeNull();
  });
});

describe('providerDisplayKey (#644)', () => {
  it('prefers the canonical provider', () => {
    expect(providerDisplayKey({ asn: 24940, asnName: 'Hetzner Online GmbH' })).toBe('Hetzner');
  });

  it('falls back to the cleaned network name', () => {
    expect(providerDisplayKey({ asnName: 'Comcast Cable Communications' })).toBe(
      'Comcast Cable Communications',
    );
  });

  it('returns null when nothing is known', () => {
    expect(providerDisplayKey({})).toBeNull();
  });
});

describe('asnKey (#644)', () => {
  it('formats the canonical bucket key', () => {
    expect(asnKey(16509)).toBe('AS16509');
  });
});
