import { describe, it, expect } from 'vitest';
import { diffChangedNodeKeys, formatAgo, nodeRowKey } from '@/lib/stats-freshness';
import type { StatsNode } from '@/lib/hooks/useWebSocket';

function makeNode(overrides: Partial<StatsNode> = {}): StatsNode {
  return {
    name: 'node-a',
    chainId: 50,
    network: 'mainnet',
    ip: '1.2.3.4',
    coinbase: null,
    clientType: 'geth',
    clientVersion: null,
    blockNumber: 100,
    blockHash: null,
    peers: 10,
    pending: 2,
    gasPrice: null,
    latencyMs: 42,
    active: true,
    syncing: false,
    mining: true,
    uptimePercent: 99,
    propagationMs: 300,
    lastCommitted: null,
    lat: null,
    lng: null,
    country: null,
    ...overrides,
  };
}

describe('nodeRowKey', () => {
  it('combines name and ip, tolerating a null ip', () => {
    // #848: chainId is part of the key. /stats serves the IP-masked anon
    // payload, so name+ip alone collided (156 rows -> 130 keys), and duplicate
    // React keys left stale rows in the DOM on every push.
    expect(nodeRowKey(makeNode())).toBe('node-a|1.2.3.4|50');
    expect(nodeRowKey(makeNode({ ip: null }))).toBe('node-a||50');
    // The collision the old key could not express:
    expect(nodeRowKey(makeNode({ ip: null, chainId: 51 }))).not.toBe(
      nodeRowKey(makeNode({ ip: null, chainId: 50 }))
    );
  });
});

describe('diffChangedNodeKeys', () => {
  it('returns an empty set when there is no previous payload (first render)', () => {
    expect(diffChangedNodeKeys(null, [makeNode()]).size).toBe(0);
    expect(diffChangedNodeKeys(undefined, [makeNode()]).size).toBe(0);
    expect(diffChangedNodeKeys([makeNode()], null).size).toBe(0);
  });

  it('returns an empty set when nothing changed', () => {
    const a = [makeNode(), makeNode({ name: 'node-b', ip: '5.6.7.8' })];
    const b = [makeNode(), makeNode({ name: 'node-b', ip: '5.6.7.8' })];
    expect(diffChangedNodeKeys(a, b).size).toBe(0);
  });

  it('does not flag routine telemetry: block advance, peer wobble, txpool churn', () => {
    const prev = [makeNode(), makeNode({ name: 'node-b', ip: '5.6.7.8' })];
    const next = [
      makeNode({ blockNumber: 101 }),
      makeNode({ name: 'node-b', ip: '5.6.7.8', peers: 11, pending: 9 }),
    ];
    expect(diffChangedNodeKeys(prev, next).size).toBe(0);
  });

  it('flags state changes: offline, syncing flip, peers lost', () => {
    const prev = [makeNode(), makeNode({ name: 'node-b', ip: '5.6.7.8' }), makeNode({ name: 'node-c', ip: '7.7.7.7' })];
    const next = [
      makeNode({ active: !makeNode().active }),
      makeNode({ name: 'node-b', ip: '5.6.7.8', syncing: !makeNode().syncing }),
      makeNode({ name: 'node-c', ip: '7.7.7.7', peers: 0 }),
    ];
    expect(diffChangedNodeKeys(prev, next)).toEqual(
      new Set(['node-a|1.2.3.4|50', 'node-b|5.6.7.8|50', 'node-c|7.7.7.7|50'])
    );
  });

  it('does not flag rows where only non-diffed fields moved (latency, uptime…)', () => {
    const prev = [makeNode()];
    const next = [makeNode({ latencyMs: 500, uptimePercent: 50, propagationMs: 999 })];
    expect(diffChangedNodeKeys(prev, next).size).toBe(0);
  });

  it('treats a newly appeared node as changed so its row flashes in', () => {
    const prev = [makeNode()];
    const next = [makeNode(), makeNode({ name: 'node-new', ip: '9.9.9.9' })];
    expect(diffChangedNodeKeys(prev, next)).toEqual(new Set(['node-new|9.9.9.9|50']));
  });

  it('distinguishes nodes with the same name but different ips', () => {
    const prev = [makeNode({ ip: '1.1.1.1' }), makeNode({ ip: '2.2.2.2' })];
    const next = [makeNode({ ip: '1.1.1.1' }), makeNode({ ip: '2.2.2.2', active: !makeNode().active })];
    expect(diffChangedNodeKeys(prev, next)).toEqual(new Set(['node-a|2.2.2.2|50']));
  });

  it('flags peers recovering from unknown/zero, not null ↔ 0', () => {
    expect(diffChangedNodeKeys([makeNode({ peers: null })], [makeNode({ peers: 0 })]).size).toBe(0);
    expect(diffChangedNodeKeys([makeNode({ peers: 0 })], [makeNode({ peers: 5 })])).toEqual(
      new Set(['node-a|1.2.3.4|50'])
    );
  });
});

describe('formatAgo', () => {
  it('renders sub-minute latency with one decimal', () => {
    expect(formatAgo(800)).toBe('0.8s ago');
    expect(formatAgo(10_000)).toBe('10.0s ago');
    expect(formatAgo(59_900)).toBe('59.9s ago');
  });

  it('switches to minutes at 60s', () => {
    expect(formatAgo(60_000)).toBe('1m 00s ago');
    expect(formatAgo(65_000)).toBe('1m 05s ago');
  });

  it('clamps negative values to zero', () => {
    expect(formatAgo(-50)).toBe('0.0s ago');
  });
});
