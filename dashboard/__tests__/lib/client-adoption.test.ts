import { describe, it, expect } from 'vitest';
import {
  parseVersionParts,
  compareVersions,
  isVersionMinorsBehind,
  latestVersionsByKey,
  buildClientAdoption,
  buildSnapshotRows,
  firstSeenKey,
} from '@/lib/client-adoption';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-07-26T00:00:00Z');

describe('parseVersionParts', () => {
  it('parses normalized version tokens', () => {
    expect(parseVersionParts('v2.7.1-stable-0648a96a')).toEqual([2, 7, 1]);
    expect(parseVersionParts('v2.8.0')).toEqual([2, 8, 0]);
    expect(parseVersionParts('v1.17.4-xdc.7-linux-amd64')).toEqual([1, 17, 4]);
    expect(parseVersionParts('3.5.2')).toEqual([3, 5, 2]);
    expect(parseVersionParts('v00.0-develop-abcdef')).toEqual([0, 0, 0]);
  });

  it('returns null for unparseable input', () => {
    expect(parseVersionParts(null)).toBeNull();
    expect(parseVersionParts('')).toBeNull();
    expect(parseVersionParts('unknown')).toBeNull();
    expect(parseVersionParts('develop')).toBeNull();
  });
});

describe('compareVersions', () => {
  it('orders semver-ish tokens', () => {
    expect(compareVersions('v2.8.0', 'v2.7.1')).toBeGreaterThan(0);
    expect(compareVersions('v2.7.1', 'v2.8.0')).toBeLessThan(0);
    expect(compareVersions('v2.7.1', 'v2.7.1-stable-abc')).toBe(0);
    expect(compareVersions('v2.7.2', 'v2.7.1')).toBeGreaterThan(0);
  });

  it('returns null when either side is unparseable', () => {
    expect(compareVersions('garbage', 'v2.7.1')).toBeNull();
    expect(compareVersions('v2.7.1', null)).toBeNull();
  });
});

describe('isVersionMinorsBehind', () => {
  it('flags nodes >= threshold minors behind', () => {
    expect(isVersionMinorsBehind('v2.6.0', 'v2.8.0', 2)).toBe(true);
    expect(isVersionMinorsBehind('v2.7.0', 'v2.8.0', 2)).toBe(false);
    expect(isVersionMinorsBehind('v2.7.0', 'v2.8.0', 1)).toBe(true);
  });

  it('treats a newer major as behind, patch-only as not behind', () => {
    expect(isVersionMinorsBehind('v2.9.0', 'v3.0.0', 2)).toBe(true);
    expect(isVersionMinorsBehind('v2.8.0', 'v2.8.4', 2)).toBe(false);
  });

  it('never flags equal or newer node versions', () => {
    expect(isVersionMinorsBehind('v2.8.0', 'v2.8.0', 2)).toBe(false);
    expect(isVersionMinorsBehind('v2.9.0', 'v2.8.0', 2)).toBe(false);
  });

  it('is fail-quiet on garbage strings', () => {
    expect(isVersionMinorsBehind('not-a-version', 'v2.8.0', 2)).toBe(false);
    expect(isVersionMinorsBehind('v2.6.0', 'garbage', 2)).toBe(false);
    expect(isVersionMinorsBehind(null, 'v2.8.0', 2)).toBe(false);
  });
});

describe('latestVersionsByKey', () => {
  it('finds the latest parseable version per client key', () => {
    const latest = latestVersionsByKey([
      { chainId: 50, clientType: null, clientVersion: 'XDC/node1/v2.7.1-stable-abc/linux-amd64/go1.24' },
      { chainId: 50, clientType: null, clientVersion: 'XDC/node2/v2.8.0-stable-def/linux-amd64/go1.24' },
      { chainId: 50, clientType: null, clientVersion: 'besu/v24.1.0/linux-x86_64/openjdk-java-21' },
      { chainId: 50, clientType: null, clientVersion: 'besu/v00.0-develop-x/osx-aarch_64/openjdk-java-21' },
    ]);
    expect(latest.get('xdc')).toBe('v2.8.0-stable-def');
    expect(latest.get('besu')).toBe('v24.1.0');
  });

  it('ignores unparseable versions', () => {
    const latest = latestVersionsByKey([
      { chainId: 50, clientType: 'geth', clientVersion: 'garbage-no-version' },
    ]);
    expect(latest.size).toBe(0);
  });
});

describe('buildClientAdoption', () => {
  const fleet = [
    { chainId: 50, clientType: null, clientVersion: 'XDC/mn-01/v2.8.0-stable-aaa/linux-amd64/go1.24' },
    { chainId: 50, clientType: null, clientVersion: 'XDC/mn-02/v2.8.0-stable-aaa/linux-amd64/go1.24' },
    { chainId: 50, clientType: null, clientVersion: 'XDC/mn-03/v2.7.1-stable-bbb/linux-amd64/go1.24' },
    { chainId: 50, clientType: null, clientVersion: 'erigon/3.5.2/linux-amd64/go1.25' },
    { chainId: 51, clientType: null, clientVersion: 'besu/v24.1.0/linux-x86_64/openjdk-java-21' },
    { chainId: null, clientType: 'geth', clientVersion: 'XDC/ModernGeth-05/v1.17.4-xdc.7-ccc/linux-amd64/go1.24' },
  ];

  it('groups per chain and per client with share percentages', () => {
    const report = buildClientAdoption(fleet, { now: NOW });
    expect(report.chains).toHaveLength(3);

    const mainnet = report.chains.find(c => c.chainId === 50)!;
    expect(mainnet.label).toBe('XDC Mainnet');
    expect(mainnet.totalNodes).toBe(4);

    const xdc = mainnet.clients.find(c => c.key === 'xdc')!;
    expect(xdc.count).toBe(3);
    expect(xdc.pct).toBe(75);
    expect(xdc.latestVersion).toBe('v2.8.0-stable-aaa');
    expect(xdc.versions.map(v => [v.version, v.count])).toEqual([
      ['v2.8.0-stable-aaa', 2],
      ['v2.7.1-stable-bbb', 1],
    ]);
    expect(xdc.versions[0]?.pct).toBeCloseTo(66.7);

    // NULL chain is grouped last under "Unknown network".
    const unknown = report.chains[report.chains.length - 1]!;
    expect(unknown.chainId).toBeNull();
    expect(unknown.label).toBe('Unknown network');
    // The modern XDC geth fork parses to the 'geth' key (lib/clients rules).
    expect(unknown.clients[0]?.key).toBe('geth');
  });

  it('marks versions stale only when a newer version is older than staleDays', () => {
    const firstSeen = new Map([
      [firstSeenKey(50, 'xdc', 'v2.8.0-stable-aaa'), new Date(NOW.getTime() - 10 * DAY_MS)],
    ]);
    const report = buildClientAdoption(fleet, { now: NOW, staleDays: 7, firstSeen });
    const xdc = report.chains.find(c => c.chainId === 50)!.clients.find(c => c.key === 'xdc')!;
    const old = xdc.versions.find(v => v.version === 'v2.7.1-stable-bbb')!;
    const current = xdc.versions.find(v => v.version === 'v2.8.0-stable-aaa')!;
    expect(old.stale).toBe(true);
    expect(old.minorsBehind).toBe(1);
    expect(current.stale).toBe(false);
    expect(current.minorsBehind).toBe(0);
    expect(report.snapshotHistory).toBe(true);
  });

  it('does not flag staleness inside the grace window', () => {
    const firstSeen = new Map([
      [firstSeenKey(50, 'xdc', 'v2.8.0-stable-aaa'), new Date(NOW.getTime() - 3 * DAY_MS)],
    ]);
    const report = buildClientAdoption(fleet, { now: NOW, staleDays: 7, firstSeen });
    const xdc = report.chains.find(c => c.chainId === 50)!.clients.find(c => c.key === 'xdc')!;
    expect(xdc.versions.every(v => !v.stale)).toBe(true);
  });

  it('fails quiet without snapshot history (no false stale flags)', () => {
    const report = buildClientAdoption(fleet, { now: NOW, staleDays: 7 });
    for (const chain of report.chains) {
      for (const client of chain.clients) {
        expect(client.versions.every(v => !v.stale)).toBe(true);
      }
    }
    expect(report.snapshotHistory).toBe(false);
  });

  it('handles empty and hostile input', () => {
    expect(buildClientAdoption([], { now: NOW }).chains).toHaveLength(0);
    const hostile = buildClientAdoption(
      [
        { chainId: 50, clientType: '<script>alert(1)</script>', clientVersion: '<img src=x>' },
        { chainId: 50, clientType: null, clientVersion: null },
        { chainId: 50, clientType: '', clientVersion: 'x'.repeat(5000) },
      ],
      { now: NOW }
    );
    expect(hostile.chains).toHaveLength(1);
    expect(hostile.chains[0]?.totalNodes).toBe(3);
  });
});

describe('buildSnapshotRows', () => {
  it('folds the fleet into per-(chain, client, version, source) counts', () => {
    const rows = buildSnapshotRows([
      { name: 'mn-01', chainId: 50, clientType: null, clientVersion: 'XDC/mn-01/v2.8.0/linux-amd64/go1.24' },
      { name: 'mn-02', chainId: 50, clientType: null, clientVersion: 'XDC/mn-02/v2.8.0/linux-amd64/go1.24' },
      { name: 'mn-03', chainId: 50, clientType: null, clientVersion: 'XDC/mn-03/v2.7.1/linux-amd64/go1.24' },
      { name: '7d0c8f2e-1234-4abc-9def-0123456789ab', chainId: 50, clientType: 'geth', clientVersion: 'XDC/agent/v2.8.0/linux-amd64/go1.24' },
      { name: 'chainless', chainId: null, clientType: null, clientVersion: 'XDC/x/v2.8.0' },
    ]);

    const xdc280ethstats = rows.find(r => r.chainId === 50 && r.clientKey === 'xdc' && r.version === 'v2.8.0' && r.source === 'ethstats');
    const xdc280agent = rows.find(r => r.chainId === 50 && r.clientKey === 'xdc' && r.version === 'v2.8.0' && r.source === 'agent');
    expect(xdc280ethstats?.nodeCount).toBe(2);
    expect(xdc280agent?.nodeCount).toBe(1);
    expect(rows.find(r => r.version === 'v2.7.1')?.nodeCount).toBe(1);
    // NULL-chain nodes are skipped (the unique key cannot dedupe them).
    expect(rows.every(r => r.chainId != null)).toBe(true);
  });
});
