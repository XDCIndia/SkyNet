/**
 * Unit tests for lib/threat-intel.ts (#687)
 *
 * Covers the pure logic: indicator validation/normalization, feed body
 * parsing (hostile input fails closed), feed source resolution from env,
 * the enode IP extractor, and observation matching. Scanning, persistence,
 * and alerting are thin DB/network wrappers and are not exercised here.
 */

import { describe, it, expect } from 'vitest';
import {
  CURATED_THREAT_FEEDS,
  CURATED_THREAT_IOCS,
  buildIocIndex,
  extractHost,
  extractIpFromEnode,
  isValidDomain,
  isValidEvmAddress,
  isValidIpv4,
  matchObservations,
  normalizeIoc,
  parseFeedBody,
  resolveFeedSources,
  type ThreatIoc,
} from '@/lib/threat-intel';

describe('indicator validation', () => {
  it('validates IPv4 strictly, including octet ranges', () => {
    expect(isValidIpv4('1.2.3.4')).toBe(true);
    expect(isValidIpv4('255.255.255.255')).toBe(true);
    expect(isValidIpv4('256.1.1.1')).toBe(false);
    expect(isValidIpv4('1.2.3')).toBe(false);
    expect(isValidIpv4('1.2.3.4.5')).toBe(false);
    expect(isValidIpv4('01.2.3.4')).toBe(true); // leading zeros still parse
    expect(isValidIpv4('not-an-ip')).toBe(false);
  });

  it('validates EVM addresses strictly (lowercase 0x + 40 hex)', () => {
    expect(isValidEvmAddress('0x0000000000000000000000000000000000000000')).toBe(true);
    expect(isValidEvmAddress('0x' + 'a'.repeat(40))).toBe(true);
    expect(isValidEvmAddress('0x' + 'A'.repeat(40))).toBe(false); // not normalized
    expect(isValidEvmAddress('0x' + 'a'.repeat(39))).toBe(false);
    expect(isValidEvmAddress('0x' + 'g'.repeat(40))).toBe(false);
  });

  it('validates domains conservatively', () => {
    expect(isValidDomain('evil.example.com')).toBe(true);
    expect(isValidDomain('sub.a-b.example.org')).toBe(true);
    expect(isValidDomain('no-tld')).toBe(false);
    expect(isValidDomain('-leading.example.com')).toBe(false);
    expect(isValidDomain('trailing-.example.com')).toBe(false);
    expect(isValidDomain('example.com/path')).toBe(false);
    expect(isValidDomain('1.2.3.4')).toBe(false); // numeric TLD rejected
  });

  it('normalizeIoc lowercases and fails closed on garbage', () => {
    expect(normalizeIoc('ipv4', ' 10.0.0.1 ')).toBe('10.0.0.1');
    expect(normalizeIoc('address', '0X' + 'A'.repeat(40))).toBe('0x' + 'a'.repeat(40));
    expect(normalizeIoc('domain', 'EVIL.Example.COM')).toBe('evil.example.com');
    expect(normalizeIoc('ipv4', '999.1.1.1')).toBeNull();
    expect(normalizeIoc('domain', '')).toBeNull();
    expect(normalizeIoc('address', '0x123')).toBeNull();
  });
});

describe('extractHost', () => {
  it('reduces URLs to a bare host', () => {
    expect(extractHost('https://evil.example.com/path?q=1')).toBe('evil.example.com');
    expect(extractHost('http://evil.example.com:8080/x')).toBe('evil.example.com');
    expect(extractHost('evil.example.com')).toBe('evil.example.com');
  });
});

describe('parseFeedBody', () => {
  const ipFeed = { iocType: 'ipv4' as const, format: 'text' as const, id: 'test' };

  it('parses text feeds, skipping comments and blanks', () => {
    const body = '# comment\n1.2.3.4\n\n  5.6.7.8  \n# trailing\n';
    const iocs = parseFeedBody(ipFeed, body);
    expect(iocs.map((i) => i.value)).toEqual(['1.2.3.4', '5.6.7.8']);
    expect(iocs[0]).toMatchObject({ type: 'ipv4', severity: 'warning', source: 'test' });
  });

  it('drops invalid lines instead of propagating them', () => {
    const body = '1.2.3.4\n999.1.1.1\ngarbage\n2.3.4.5';
    expect(parseFeedBody(ipFeed, body).map((i) => i.value)).toEqual(['1.2.3.4', '2.3.4.5']);
  });

  it('reduces URL feeds to hosts for domain indicators', () => {
    const feed = { iocType: 'domain' as const, format: 'text' as const, id: 'urlhaus' };
    const iocs = parseFeedBody(feed, 'https://evil.example.com/mal.exe\nplain.example.org');
    expect(iocs.map((i) => i.value)).toEqual(['evil.example.com', 'plain.example.org']);
  });

  it('parses JSON feeds of strings or {value} objects', () => {
    const feed = { iocType: 'address' as const, format: 'json' as const, id: 'json-feed' };
    const addr = '0x' + 'b'.repeat(40);
    const iocs = parseFeedBody(feed, JSON.stringify([addr, { value: addr.toUpperCase() }, { nope: 1 }, 42]));
    expect(iocs).toHaveLength(2);
    expect(iocs[0]!.value).toBe(addr);
  });

  it('returns nothing for malformed JSON (fail closed)', () => {
    const feed = { iocType: 'ipv4' as const, format: 'json' as const, id: 'json-feed' };
    expect(parseFeedBody(feed, '{not json')).toEqual([]);
    expect(parseFeedBody(feed, '{"a": 1}')).toEqual([]);
  });
});

describe('resolveFeedSources', () => {
  it('returns no feeds by default (curated feeds ship disabled)', () => {
    expect(resolveFeedSources({})).toEqual([]);
  });

  it('enables curated feeds by id via THREAT_INTEL_FEEDS', () => {
    const sources = resolveFeedSources({ THREAT_INTEL_FEEDS: 'ipsum, urlhaus' });
    expect(sources.map((s) => s.id)).toEqual(['ipsum', 'urlhaus']);
  });

  it('ignores unknown curated feed ids', () => {
    expect(resolveFeedSources({ THREAT_INTEL_FEEDS: 'nope' })).toEqual([]);
  });

  it('adds operator URLs from THREAT_INTEL_FEED_URLS with defaults', () => {
    const sources = resolveFeedSources({
      THREAT_INTEL_FEED_URLS: 'https://intel.example.com/feed.txt|domain|text, https://intel.example.com/iocs.json|address|json',
    });
    expect(sources).toHaveLength(2);
    expect(sources[0]).toMatchObject({ id: 'custom-1', iocType: 'domain', format: 'text' });
    expect(sources[1]).toMatchObject({ id: 'custom-2', iocType: 'address', format: 'json' });
  });

  it('applies ipv4|text defaults and rejects non-TLS or invalid entries', () => {
    const sources = resolveFeedSources({
      THREAT_INTEL_FEED_URLS:
        'https://intel.example.com/plain.txt, http://insecure.example.com/x, https://intel.example.com/bad|bogus, https://intel.example.com/bad2|ipv4|xml',
    });
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({ iocType: 'ipv4', format: 'text' });
  });
});

describe('extractIpFromEnode', () => {
  it('extracts the host IP from enode URLs', () => {
    expect(extractIpFromEnode('enode://abcdef@1.2.3.4:30303')).toBe('1.2.3.4');
    expect(extractIpFromEnode('enode://abcdef@10.0.0.9:30303?discport=30301')).toBe('10.0.0.9');
  });

  it('returns null for missing/invalid enodes', () => {
    expect(extractIpFromEnode(null)).toBeNull();
    expect(extractIpFromEnode('')).toBeNull();
    expect(extractIpFromEnode('enode://no-host')).toBeNull();
    expect(extractIpFromEnode('enode://abcdef@999.1.1.1:30303')).toBeNull();
  });
});

describe('matchObservations', () => {
  const iocs: ThreatIoc[] = [
    { type: 'ipv4', value: '6.6.6.6', severity: 'warning', source: 'curated' },
    { type: 'address', value: '0x' + 'd'.repeat(40), severity: 'critical', source: 'curated' },
  ];
  const index = buildIocIndex(iocs);

  it('matches peer IPs and watched addresses against the index', () => {
    const matches = matchObservations(index, [
      { kind: 'peer_ip', value: '6.6.6.6', nodeId: 'node-1', label: 'validator-1' },
      { kind: 'peer_ip', value: '1.1.1.1', nodeId: 'node-1', label: 'validator-1' },
      { kind: 'watched_address', value: '0x' + 'D'.repeat(40), nodeId: null, label: 'bridge' },
    ]);
    expect(matches).toHaveLength(2);
    expect(matches[0]!.ioc.value).toBe('6.6.6.6');
    expect(matches[1]!.ioc.severity).toBe('critical');
  });

  it('never matches across indicator types', () => {
    const matches = matchObservations(index, [
      { kind: 'peer_ip', value: '0x' + 'd'.repeat(40), nodeId: null, label: 'x' },
    ]);
    expect(matches).toEqual([]);
  });

  it('skips unparseable observations (fail closed)', () => {
    const matches = matchObservations(index, [
      { kind: 'peer_ip', value: 'garbage', nodeId: null, label: 'x' },
    ]);
    expect(matches).toEqual([]);
  });
});

describe('registry integrity', () => {
  it('curated feeds have unique ids, TLS urls, and ship disabled', () => {
    const ids = new Set<string>();
    for (const feed of CURATED_THREAT_FEEDS) {
      expect(ids.has(feed.id), feed.id).toBe(false);
      ids.add(feed.id);
      expect(feed.url, feed.id).toMatch(/^https:\/\//);
      expect(feed.enabledByDefault, feed.id).toBe(false);
    }
  });

  it('curated indicators are all valid for their declared type', () => {
    for (const ioc of CURATED_THREAT_IOCS) {
      expect(normalizeIoc(ioc.type, ioc.value), ioc.value).toBe(ioc.value);
      expect(['critical', 'warning']).toContain(ioc.severity);
      expect(ioc.source.length).toBeGreaterThan(0);
    }
  });
});
