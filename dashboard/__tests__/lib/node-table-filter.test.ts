import { describe, it, expect } from 'vitest';
import { filterNodeRows, matchesQuery, matchesQuickFilters, syncModesOf } from '@/lib/node-table-filter';
import type { StatsNode } from '@/lib/hooks/useWebSocket';
import type { NodeTableRole } from '@/lib/stats-operator';

const node = (p: Partial<StatsNode> & { name: string }): StatsNode =>
  ({
    chainId: 2040,
    network: null,
    ip: null,
    coinbase: null,
    clientType: 'geth',
    clientVersion: 'XDC/v1.17.9-xdc.19',
    blockNumber: 1,
    blockHash: null,
    peers: 1,
    pending: 0,
    gasPrice: null,
    latencyMs: null,
    active: true,
    syncing: false,
    mining: null,
    uptimePercent: null,
    propagationMs: null,
    lastCommitted: null,
    lat: null,
    lng: null,
    country: null,
    ...p,
  }) as StatsNode;

describe('matchesQuery', () => {
  const n = node({ name: 'xdc03-net2040-modern-3599', coinbase: '0x359908c3', aliases: ['xdc01-net2040-modern-3599'], syncMode: 'snap', stateScheme: 'path' });
  it('matches name, alias, coinbase, client and sync label, case-insensitively', () => {
    for (const q of ['XDC03', 'xdc01-net2040', '0x3599', 'geth', 'snap · path', 'v1.17.9']) expect(matchesQuery(n, q)).toBe(true);
    expect(matchesQuery(n, 'besu')).toBe(false);
  });
  it('blank query matches everything', () => {
    expect(matchesQuery(n, '  ')).toBe(true);
  });
});

describe('matchesQuickFilters', () => {
  const live = node({ name: 'v', syncMode: 'full' });
  it('validators vs followers by table role', () => {
    expect(matchesQuickFilters(live, new Set(['validators']), 'seated')).toBe(true);
    expect(matchesQuickFilters(live, new Set(['validators']), 'not_masternode')).toBe(false);
    expect(matchesQuickFilters(live, new Set(['followers']), 'not_masternode')).toBe(true);
    expect(matchesQuickFilters(live, new Set(['followers']), 'producer')).toBe(false);
  });
  it('syncing requires active+syncing; offline requires !active', () => {
    expect(matchesQuickFilters(node({ name: 's', syncing: true }), new Set(['syncing']), 'unmeasured')).toBe(true);
    expect(matchesQuickFilters(node({ name: 's', syncing: true, active: false }), new Set(['syncing']), 'unmeasured')).toBe(false);
    expect(matchesQuickFilters(node({ name: 'o', active: false }), new Set(['offline']), 'unmeasured')).toBe(true);
    expect(matchesQuickFilters(live, new Set(['offline']), 'unmeasured')).toBe(false);
  });
  it('sync:<mode> chips match the reported syncMode exactly; filters AND together', () => {
    expect(matchesQuickFilters(live, new Set(['sync:full']), 'seated')).toBe(true);
    expect(matchesQuickFilters(live, new Set(['sync:snap']), 'seated')).toBe(false);
    expect(matchesQuickFilters(live, new Set(['sync:full', 'followers']), 'seated')).toBe(false);
    expect(matchesQuickFilters(node({ name: 'm', syncMode: 'minimal' }), new Set(['sync:minimal']), 'seated')).toBe(true);
  });
});

describe('filterNodeRows / syncModesOf', () => {
  const nodes = [
    node({ name: 'seat', syncMode: 'full' }),
    node({ name: 'snapper', syncMode: 'snap', active: false }),
    node({ name: 'plain' }),
  ];
  const roleOf = (n: StatsNode): NodeTableRole => (n.name === 'seat' ? 'seated' : 'not_masternode');
  it('returns a copy when nothing is active', () => {
    const out = filterNodeRows(nodes, '', new Set(), roleOf);
    expect(out).toEqual(nodes);
    expect(out).not.toBe(nodes);
  });
  it('combines query and chips', () => {
    expect(filterNodeRows(nodes, 'snap', new Set(['offline']), roleOf).map((n) => n.name)).toEqual(['snapper']);
    expect(filterNodeRows(nodes, '', new Set(['validators']), roleOf).map((n) => n.name)).toEqual(['seat']);
  });
  it('lists distinct sync modes sorted', () => {
    expect(syncModesOf(nodes)).toEqual(['full', 'snap']);
    expect(syncModesOf([...nodes, node({ name: 'm', syncMode: 'minimal' })])).toEqual(['full', 'minimal', 'snap']);
  });
});
