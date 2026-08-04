/**
 * Unit tests for the peer intelligence engine (Issue #414).
 * Pure logic — no DOM or rendering required.
 */
import { describe, it, expect } from 'vitest';
import {
  buildPeerGraph,
  computeGeoConcentration,
  computePeerIntelligence,
  detectIsolationRisk,
  MIN_HEALTHY_PEER_COUNT,
  PeerSnapshotInput,
} from '@/lib/peer-intelligence';

const fleetNodes = [
  { id: 'node-1', name: 'alpha' },
  { id: 'node-2', name: 'beta' },
  { id: 'node-3', name: 'gamma' },
];

function snap(overrides: Partial<PeerSnapshotInput>): PeerSnapshotInput {
  return {
    nodeId: 'node-1',
    nodeName: 'alpha',
    enode: 'enode://aaa',
    name: 'peer-a',
    clientVersion: 'XDC/v1.0',
    protocols: ['eth/68'],
    direction: 'outbound',
    latencyMs: 40,
    country: 'DE',
    city: 'Berlin',
    ...overrides,
  };
}

describe('buildPeerGraph', () => {
  it('creates one vertex per fleet node and per unique peer', () => {
    const graph = buildPeerGraph([
      snap({}),
      snap({ nodeId: 'node-2', nodeName: 'beta', enode: 'enode://bbb', name: 'peer-b' }),
      // same peer connected to a second node → still one peer vertex
      snap({ nodeId: 'node-2', nodeName: 'beta' }),
    ]);

    const fleet = graph.nodes.filter((n) => n.kind === 'fleet');
    const peers = graph.nodes.filter((n) => n.kind === 'peer');
    expect(fleet).toHaveLength(2);
    expect(peers).toHaveLength(2);
    expect(graph.edges).toHaveLength(3);
  });

  it('scores edges and keeps the best quality score on the peer vertex', () => {
    const graph = buildPeerGraph([
      snap({ latencyMs: 500 }),
      snap({ nodeId: 'node-2', nodeName: 'beta', latencyMs: 20 }),
    ]);
    const peer = graph.nodes.find((n) => n.kind === 'peer');
    expect(peer?.qualityScore).toBe(100);
    const slowEdge = graph.edges.find((e) => e.from === 'node-1');
    expect(slowEdge?.qualityScore).toBeLessThan(50);
  });

  it('skips snapshots without an enode', () => {
    const graph = buildPeerGraph([snap({ enode: '' })]);
    expect(graph.nodes).toHaveLength(0);
    expect(graph.edges).toHaveLength(0);
  });
});

describe('computePeerIntelligence', () => {
  it('flags peers with high latency jitter as unstable', () => {
    const peers = computePeerIntelligence(
      [snap({})],
      [{ enode: 'enode://aaa', snapshots: 50, nodes: 1, avgLatencyMs: 60, latencyStddevMs: 150 }]
    );
    expect(peers).toHaveLength(1);
    expect(peers[0]!.unstable).toBe(true);
    expect(peers[0]!.unstableReasons.join(' ')).toContain('jitter');
  });

  it('flags chronically slow peers as unstable', () => {
    const peers = computePeerIntelligence(
      [snap({ latencyMs: 450 })],
      [{ enode: 'enode://aaa', snapshots: 50, nodes: 1, avgLatencyMs: 450, latencyStddevMs: 20 }]
    );
    expect(peers[0]!.unstable).toBe(true);
    expect(peers[0]!.unstableReasons.join(' ')).toContain('avg latency');
  });

  it('leaves stable peers alone and counts distinct connected nodes', () => {
    const peers = computePeerIntelligence(
      [snap({}), snap({ nodeId: 'node-2', nodeName: 'beta' })],
      [{ enode: 'enode://aaa', snapshots: 50, nodes: 2, avgLatencyMs: 45, latencyStddevMs: 10 }]
    );
    expect(peers[0]!.unstable).toBe(false);
    expect(peers[0]!.connectedNodes).toBe(2);
  });

  it('tolerates missing history', () => {
    const peers = computePeerIntelligence([snap({})], []);
    expect(peers[0]!.unstable).toBe(false);
    expect(peers[0]!.avgLatencyMs).toBeNull();
  });
});

describe('computeGeoConcentration', () => {
  it('reports low concentration for a well distributed peer set', () => {
    const countries = ['DE', 'US', 'SG', 'BR', 'AU', 'JP', 'IN', 'CA', 'NL', 'FR'];
    const snapshots = countries.map((country, i) =>
      snap({ enode: `enode://${i}`, country })
    );
    const geo = computeGeoConcentration(snapshots);
    expect(geo.uniqueCountries).toBe(10);
    expect(geo.measured).toBe(true);
    expect(geo.level).toBe('low');
    expect(geo.hhi).toBeLessThan(0.15);
  });

  it('reports high concentration when one country dominates', () => {
    const snapshots = [
      ...Array.from({ length: 8 }, (_, i) => snap({ enode: `enode://de${i}`, country: 'DE' })),
      snap({ enode: 'enode://us1', country: 'US' }),
      snap({ enode: 'enode://sg1', country: 'SG' }),
    ];
    const geo = computeGeoConcentration(snapshots);
    expect(geo.measured).toBe(true);
    expect(geo.level).toBe('high');
    expect(geo.topCountry).toBe('DE');
    expect(geo.topCountryShare).toBeCloseTo(0.8, 1);
  });

  it('counts unique peers, not connections', () => {
    const snapshots = [
      snap({ country: 'DE' }),
      snap({ nodeId: 'node-2', nodeName: 'beta', country: 'DE' }),
    ];
    const geo = computeGeoConcentration(snapshots);
    expect(geo.totalPeers).toBe(1);
  });

  it('#883: reports unmeasured (not a fabricated "low" risk) for an empty peer set', () => {
    const geo = computeGeoConcentration([]);
    expect(geo.totalPeers).toBe(0);
    expect(geo.hhi).toBe(0);
    expect(geo.topCountry).toBeNull();
    // Before the fix, an empty set fell through the hhi>=0.25/>=0.15 checks
    // into a hardcoded `level: 'low'` — a confident "low concentration risk"
    // verdict computed from zero peers. It must now be unmeasured with no
    // level at all, not a fabricated healthy value.
    expect(geo.measured).toBe(false);
    expect(geo.level).toBeNull();
  });
});

describe('detectIsolationRisk', () => {
  it('flags nodes below the healthy peer count as high risk', () => {
    const risks = detectIsolationRisk(fleetNodes, [snap({ nodeId: 'node-3', nodeName: 'gamma' })]);
    const node1 = risks.find((r) => r.nodeId === 'node-1');
    const node3 = risks.find((r) => r.nodeId === 'node-3');
    expect(node1?.level).toBe('high');
    expect(node1?.reasons.join(' ')).toContain('only 0 peers');
    expect(node3?.level).toBe('high');
    expect(node3?.peerCount).toBe(1);
    expect(MIN_HEALTHY_PEER_COUNT).toBe(3);
  });

  it('flags single-country peer sets as medium risk', () => {
    const snapshots = ['a', 'b', 'c'].map((suffix) =>
      snap({ enode: `enode://${suffix}`, country: 'DE' })
    );
    const risks = detectIsolationRisk([fleetNodes[0]!], snapshots);
    expect(risks).toHaveLength(1);
    expect(risks[0]!.level).toBe('medium');
    expect(risks[0]!.reasons.join(' ')).toContain('all peers in DE');
  });

  it('flags one-sided connectivity as low risk', () => {
    const snapshots = ['a', 'b', 'c'].map((suffix, i) =>
      snap({ enode: `enode://${suffix}`, country: ['DE', 'US', 'SG'][i], direction: 'inbound' })
    );
    const risks = detectIsolationRisk([fleetNodes[0]!], snapshots);
    expect(risks).toHaveLength(1);
    expect(risks[0]!.level).toBe('low');
    expect(risks[0]!.reasons.join(' ')).toContain('inbound-only');
  });

  it('returns nothing for a healthy node', () => {
    const snapshots = ['a', 'b', 'c'].map((suffix, i) =>
      snap({
        enode: `enode://${suffix}`,
        country: ['DE', 'US', 'SG'][i],
        direction: i === 0 ? 'inbound' : 'outbound',
      })
    );
    expect(detectIsolationRisk([fleetNodes[0]!], snapshots)).toHaveLength(0);
  });
});
