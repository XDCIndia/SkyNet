/**
 * Unit tests for lib/ws-chain-filter.ts (RT-SERVER-2): the pure helpers
 * behind the optional per-chain subscribe filter —
 *   { type: 'subscribe', channels: ['nodes', 'blocks'], chainId: 51 }
 * parseChainIdFilter validates hostile client input; the two filter helpers
 * narrow the nodes/blocks channel payloads to a single chain.
 */

import { describe, it, expect } from 'vitest';
import {
  parseChainIdFilter,
  filterNodesPayloadForChain,
  filterBlocksPayloadForChain,
} from '@/lib/ws-chain-filter';
import type { StatsBlocksPayload, StatsNodesPayload } from '@/lib/hooks/useWebSocket';

describe('parseChainIdFilter', () => {
  it('returns undefined when the field is absent (leave filter untouched)', () => {
    expect(parseChainIdFilter(undefined)).toBeUndefined();
  });

  it('treats null and "all" as an explicit clear', () => {
    expect(parseChainIdFilter(null)).toBeNull();
    expect(parseChainIdFilter('all')).toBeNull();
    expect(parseChainIdFilter('ALL')).toBeNull();
    expect(parseChainIdFilter(' all ')).toBeNull();
  });

  it('accepts positive integer chain ids, including numeric strings', () => {
    expect(parseChainIdFilter(51)).toBe(51);
    expect(parseChainIdFilter(50)).toBe(50);
    expect(parseChainIdFilter('51')).toBe(51);
  });

  it('ignores hostile/garbage values instead of trusting them', () => {
    for (const bad of [
      0, -1, 1.5, NaN, Infinity, 'abc', '51x', '', '0', {}, [], true,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(parseChainIdFilter(bad)).toBeUndefined();
    }
  });
});

const nodesPayload: StatsNodesPayload = {
  network: [
    {
      chainId: 50, name: 'XDC Mainnet', nodeCount: 2, active: 2, syncing: 0,
      bestBlock: 100, avgBlockTime: 2000, avgPropagationMs: 200, blocksFresh: true,
    },
    {
      chainId: 51, name: 'XDC Apothem', nodeCount: 1, active: 1, syncing: 0,
      bestBlock: 7, avgBlockTime: 5000, avgPropagationMs: 300, blocksFresh: true,
    },
  ],
  nodes: [
    {
      name: 'm1', chainId: 50, network: 'mainnet', ip: null, coinbase: null,
      clientType: null, clientVersion: null, blockNumber: 100, blockHash: null,
      peers: 5, pending: 0, gasPrice: null, latencyMs: null, active: true,
      syncing: false, mining: true, uptimePercent: null, propagationMs: null,
      lastCommitted: null, lat: null, lng: null, country: null,
    },
    {
      name: 'a1', chainId: 51, network: 'apothem', ip: null, coinbase: null,
      clientType: null, clientVersion: null, blockNumber: 7, blockHash: null,
      peers: 3, pending: 0, gasPrice: null, latencyMs: null, active: true,
      syncing: false, mining: true, uptimePercent: null, propagationMs: null,
      lastCommitted: null, lat: null, lng: null, country: null,
    },
    {
      name: 'nochain', chainId: null, network: null, ip: null, coinbase: null,
      clientType: null, clientVersion: null, blockNumber: null, blockHash: null,
      peers: null, pending: null, gasPrice: null, latencyMs: null, active: false,
      syncing: false, mining: false, uptimePercent: null, propagationMs: null,
      lastCommitted: null, lat: null, lng: null, country: null,
    },
  ],
};

describe('filterNodesPayloadForChain', () => {
  it('keeps only the matching network summary and node rows', () => {
    const out = filterNodesPayloadForChain(nodesPayload, 51);
    expect(out.network).toHaveLength(1);
    expect(out.network[0]?.chainId).toBe(51);
    expect(out.nodes.map((n) => n.name)).toEqual(['a1']);
  });

  it('drops chainId:null nodes from any filtered view', () => {
    expect(filterNodesPayloadForChain(nodesPayload, 50).nodes.map((n) => n.name)).toEqual(['m1']);
  });

  it('an unknown chain yields empty lists (never throws)', () => {
    expect(filterNodesPayloadForChain(nodesPayload, 999)).toEqual({ network: [], nodes: [] });
  });
});

const blocksPayload: StatsBlocksPayload = {
  charts: {
    '50': { blockTime: [2000], difficulty: ['5'], txCount: [1], gasUsed: [21000], labels: [100] },
    '51': { blockTime: [5000], difficulty: [null], txCount: [0], gasUsed: [100], labels: [7] },
  },
  topMiners: {
    '50': [{ miner: '0xmA', blocks: 24 }],
    '51': [{ miner: '0xmB', blocks: 3 }],
  },
  propagationHistogram: {
    '50': [{ bucketMs: 100, count: 1 }],
    '51': [{ bucketMs: 250, count: 2 }],
  },
  best: {
    '50': { number: 100, hash: '0xh100', ts: '2026-06-01T00:00:00.000Z' },
    '51': { number: 7, hash: '0xh7', ts: null },
  },
  recent: {
    '50': [
      {
        number: 100,
        hash: '0xh100',
        miner: '0xmA',
        txCount: 1,
        gasUsed: 21000,
        blockTs: '2026-06-01T00:00:00.000Z',
        firstSeenAt: '2026-06-01T00:00:00.000Z',
      },
    ],
    '51': [
      {
        number: 7,
        hash: '0xh7',
        miner: '0xmB',
        txCount: 0,
        gasUsed: 100,
        blockTs: null,
        firstSeenAt: null,
      },
    ],
  },
};

describe('filterBlocksPayloadForChain', () => {
  it('keeps only the selected chain in every chain-keyed map', () => {
    const out = filterBlocksPayloadForChain(blocksPayload, 51);
    expect(Object.keys(out.charts)).toEqual(['51']);
    expect(Object.keys(out.topMiners)).toEqual(['51']);
    expect(Object.keys(out.propagationHistogram)).toEqual(['51']);
    expect(Object.keys(out.best)).toEqual(['51']);
    expect(out.charts['51']).toEqual(blocksPayload.charts['51']);
    expect(out.best['51']).toEqual({ number: 7, hash: '0xh7', ts: null });
  });

  it('an unknown chain yields empty maps', () => {
    expect(filterBlocksPayloadForChain(blocksPayload, 999)).toEqual({
      charts: {}, topMiners: {}, propagationHistogram: {}, best: {}, recent: {},
    });
  });
});
