/**
 * Unit tests for the hosting/ASN concentration analytics (issue #644).
 */

import { describe, it, expect } from 'vitest';
import {
  buildHostingConcentrationReport,
  computeHostingContraScore,
  fleetAsnKey,
  fleetProviderKey,
  peerAsnKey,
  peerProviderKey,
  type FleetHostingInput,
} from '@/lib/hosting-concentration';
import { computeConcentration } from '@/lib/decentralization';

describe('bucket keys (#644)', () => {
  it('fleetAsnKey formats numeric ASNs and passes null through', () => {
    expect(fleetAsnKey({ asn: 16509, asnName: null, hostingProvider: null })).toBe('AS16509');
    expect(fleetAsnKey({ asn: null, asnName: 'x', hostingProvider: null })).toBeNull();
  });

  it('fleetProviderKey prefers the stored provider, then normalization, then name', () => {
    expect(
      fleetProviderKey({ asn: 16509, asnName: 'AMAZON-02', hostingProvider: 'Amazon AWS' }),
    ).toBe('Amazon AWS');
    // No stored provider → normalize from ASN.
    expect(fleetProviderKey({ asn: 24940, asnName: null, hostingProvider: null })).toBe('Hetzner');
    // Unknown provider → fall back to the raw ASN name.
    expect(
      fleetProviderKey({ asn: 4134, asnName: 'CHINANET-BACKBONE', hostingProvider: null }),
    ).toBe('CHINANET-BACKBONE');
    // Nothing known → null (buckets as 'Unknown').
    expect(fleetProviderKey({ asn: null, asnName: null, hostingProvider: null })).toBeNull();
  });

  it('peerAsnKey normalizes "AS<number> <name>" to the bare AS key', () => {
    expect(peerAsnKey('AS24940 Hetzner Online GmbH')).toBe('AS24940');
    expect(peerAsnKey('AS16509')).toBe('AS16509');
    expect(peerAsnKey(null)).toBeNull();
    expect(peerAsnKey('not-an-asn')).toBe('not-an-asn');
  });

  it('peerProviderKey applies provider normalization to peer ASN strings', () => {
    expect(peerProviderKey('AS16276 OVH SAS')).toBe('OVHcloud');
    expect(peerProviderKey('AS4134 CHINANET-BACKBONE')).toBe('CHINANET-BACKBONE');
    expect(peerProviderKey(null)).toBeNull();
  });
});

describe('computeHostingContraScore (#644)', () => {
  it('returns 0 with no data', () => {
    const empty = computeConcentration([]);
    const score = computeHostingContraScore({
      fleetProvider: empty,
      fleetAsn: empty,
      peerProvider: empty,
      peerAsn: empty,
    });
    expect(score.score).toBe(0);
    expect(score.level).toBe('low');
    expect(score.components).toEqual({});
  });

  it('scores a fully concentrated dimension near 0 and flags it high', () => {
    const concentrated = computeConcentration(['AS1', 'AS1', 'AS1', 'AS1']);
    const empty = computeConcentration([]);
    const score = computeHostingContraScore({
      fleetProvider: concentrated,
      fleetAsn: empty,
      peerProvider: empty,
      peerAsn: empty,
    });
    expect(concentrated.hhi).toBe(1);
    expect(score.score).toBe(0);
    expect(score.level).toBe('high');
    expect(score.components.fleetProvider).toBe(0);
    expect(score.components.fleetAsn).toBeUndefined();
  });

  it('scores a perfectly spread dimension at 100', () => {
    const spread = computeConcentration(['a', 'b', 'c', 'd', 'e']);
    const empty = computeConcentration([]);
    const score = computeHostingContraScore({
      fleetProvider: empty,
      fleetAsn: empty,
      peerProvider: spread,
      peerAsn: spread,
    });
    // HHI = 5 * 0.2^2 = 0.2 → diversity 0.8 → score 80.
    expect(score.score).toBe(80);
    expect(score.components.peerProvider).toBe(0.8);
  });
});

describe('buildHostingConcentrationReport (#644)', () => {
  it('handles empty inputs', () => {
    const report = buildHostingConcentrationReport([], [], {
      now: new Date('2026-07-26T00:00:00Z'),
    });
    expect(report.generatedAt).toBe('2026-07-26T00:00:00.000Z');
    expect(report.fleet.asn.total).toBe(0);
    expect(report.fleet.provider.total).toBe(0);
    expect(report.peers.asn.total).toBe(0);
    expect(report.contraScore.score).toBe(0);
  });

  it('buckets fleet nodes by provider with coverage tracking', () => {
    const nodes: FleetHostingInput[] = [
      { asn: 16509, asnName: 'AMAZON-02', hostingProvider: 'Amazon AWS' },
      { asn: 16509, asnName: 'AMAZON-02', hostingProvider: 'Amazon AWS' },
      { asn: 24940, asnName: 'Hetzner Online GmbH', hostingProvider: 'Hetzner' },
      { asn: null, asnName: null, hostingProvider: null }, // not enriched yet
    ];
    const report = buildHostingConcentrationReport(nodes, []);

    expect(report.fleet.provider.total).toBe(4);
    expect(report.fleet.provider.enriched).toBe(3);
    expect(report.fleet.provider.top?.key).toBe('Amazon AWS');
    expect(report.fleet.provider.top?.count).toBe(2);
    expect(report.fleet.asn.top?.key).toBe('AS16509');
  });

  it('dedupes peers by enode before bucketing', () => {
    const report = buildHostingConcentrationReport([], [
      { enode: 'e1', asn: 'AS24940 Hetzner Online GmbH' },
      { enode: 'e1', asn: 'AS24940 Hetzner Online GmbH' }, // same peer, second report
      { enode: 'e2', asn: 'AS16276 OVH SAS' },
    ]);

    expect(report.peers.asn.total).toBe(2);
    expect(report.peers.provider.top?.key).toBeDefined();
    const keys = report.peers.provider.entries.map(e => e.key);
    expect(keys).toContain('Hetzner');
    expect(keys).toContain('OVHcloud');
  });

  it('combines fleet and peer dimensions into the contra-score', () => {
    const nodes: FleetHostingInput[] = [
      { asn: 16509, asnName: null, hostingProvider: 'Amazon AWS' },
      { asn: 24940, asnName: null, hostingProvider: 'Hetzner' },
    ];
    const peers = [
      { enode: 'e1', asn: 'AS16509 Amazon.com, Inc.' },
      { enode: 'e2', asn: 'AS16276 OVH SAS' },
    ];
    const report = buildHostingConcentrationReport(nodes, peers);

    // Every dimension is a 50/50 split → HHI 0.5 → diversity 0.5 → score 50.
    expect(report.contraScore.score).toBe(50);
    expect(Object.keys(report.contraScore.components)).toHaveLength(4);
  });
});
