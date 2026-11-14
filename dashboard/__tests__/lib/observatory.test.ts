import { describe, expect, it } from 'vitest';
import type { StatsBlocksPayload, StatsNetworkSummary, StatsNode } from '../../lib/hooks/useWebSocket';
import {
  appendObservation,
  captureContext,
  captureObservations,
  chainReference,
  chartWindow,
  DEFAULT_OBSERVATORY_RULES,
  isFrameFresh,
  MAX_HISTORY_NODES,
  MAX_OBSERVATIONS_PER_NODE,
  median,
  needsAttention,
  observationKey,
  parseNetworkScope,
  signedLagForNode,
  statusForNode,
  type NodeObservation,
  type ObservatoryContext,
} from '../../lib/observatory';

const NOW = Date.parse('2026-11-14T16:00:00Z');
const node = (overrides: Partial<StatsNode> = {}): StatsNode => ({
  name: 'xdc-node', chainId: 2040, network: 'chain-2040', ip: null, coinbase: null,
  clientType: 'geth', clientVersion: 'Geth/v1.17.10', blockNumber: 1_000,
  blockHash: null, peers: 12, pending: null, gasPrice: null, latencyMs: 25,
  active: true, syncing: false, mining: null, uptimePercent: null,
  propagationMs: null, lastCommitted: null, lat: null, lng: null, country: null,
  lastSeen: new Date(NOW - 2_000).toISOString(), ...overrides,
});
const network = (overrides: Partial<StatsNetworkSummary> = {}): StatsNetworkSummary => ({
  chainId: 2040, name: 'XDC Net2040', nodeCount: 1, active: 1, syncing: 0,
  bestBlock: 1_000, avgBlockTime: 2_000, avgPropagationMs: null,
  blocksFresh: true, ...overrides,
});
const blocks = (): StatsBlocksPayload => ({
  best: { '2040': { number: 1_000, hash: null, ts: new Date(NOW - 2_000).toISOString() } },
  recent: {}, charts: {}, topMiners: {}, propagationHistogram: {},
});
const context = (overrides: Partial<ObservatoryContext> = {}): ObservatoryContext => ({
  now: NOW, lastFrameAt: NOW - 1_000, networks: [network()], blocks: blocks(),
  rules: { ...DEFAULT_OBSERVATORY_RULES }, ...overrides,
});

describe('observatory health provenance', () => {
  it('uses each node’s own chain reference instead of the global maximum height', () => {
    const payload = blocks();
    payload.best['50'] = { number: 109_000_000, hash: null, ts: new Date(NOW).toISOString() };
    expect(statusForNode(node(), context({ blocks: payload }))).toBe('healthy');
    expect(signedLagForNode(node(), context({ blocks: payload }))).toBe(0);
  });

  it('keeps an ahead-of-reference node out of the healthy count', () => {
    const ahead = node({ blockNumber: 1_001_000 });
    expect(signedLagForNode(ahead, context())).toBe(-1_000_000);
    expect(statusForNode(ahead, context())).toBe('ahead');
    expect(needsAttention('ahead', DEFAULT_OBSERVATORY_RULES)).toBe(false);
  });

  it('does not coerce missing node heads or missing timing references into healthy values', () => {
    expect(statusForNode(node({ blockNumber: null }), context())).toBe('unmeasured');
    expect(statusForNode(node(), context({ blocks: null }))).toBe('unmeasured');
    const payload = blocks();
    payload.best['2040']!.ts = null;
    payload.recent['2040'] = [{
      number: 999, hash: null, miner: null, txCount: null, gasUsed: null,
      blockTs: new Date(NOW).toISOString(), firstSeenAt: null,
    }];
    expect(chainReference(2040, context({ blocks: payload }))).toBeNull();
  });

  it('rejects old chain references, explicit stalled summaries and future block clocks', () => {
    const payload = blocks();
    payload.best['2040']!.ts = new Date(NOW - 3_600_000).toISOString();
    expect(statusForNode(node(), context({ blocks: payload }))).toBe('unmeasured');
    expect(statusForNode(node(), context({ networks: [network({ blocksFresh: false })] }))).toBe('unmeasured');
    payload.best['2040']!.ts = new Date(NOW + 31_000).toISOString();
    expect(chainReference(2040, context({ blocks: payload }))).toBeNull();
  });

  it('expires measurements after 45 seconds even when the socket is connected', () => {
    expect(isFrameFresh(context({ lastFrameAt: NOW - 45_000 }))).toBe(false);
    expect(statusForNode(node(), context({ lastFrameAt: NOW - 45_000 }))).toBe('unmeasured');
    expect(statusForNode(node(), context({ lastFrameAt: null }))).toBe('unmeasured');
  });

  it('freezes the evaluation clock when inspecting a paused snapshot', () => {
    const paused = context({ now: NOW + 600_000, pausedAt: NOW });
    expect(statusForNode(node(), paused)).toBe('healthy');
    expect(isFrameFresh(paused)).toBe(true);
  });

  it('keeps an already paused clock when evidence is opened later', () => {
    const held = context({ now: NOW + 600_000, pausedAt: NOW });
    const captured = captureContext(held);
    expect(captured.now).toBe(NOW);
    expect(captured.pausedAt).toBe(NOW);
    expect(statusForNode(node(), captured)).toBe('healthy');
    held.rules.lag = 999;
    expect(captured.rules.lag).toBe(DEFAULT_OBSERVATORY_RULES.lag);
    expect(captureContext(context()).pausedAt).toBe(NOW);
  });

  it('distinguishes offline, syncing, catching up and threshold exceptions', () => {
    expect(statusForNode(node({ active: false }), context())).toBe('offline');
    expect(statusForNode(node({ lastSeen: new Date(NOW - 300_000).toISOString() }), context())).toBe('offline');
    expect(statusForNode(node({ syncing: true, blockNumber: 10 }), context())).toBe('syncing');
    expect(statusForNode(node({ blockNumber: 998 }), context())).toBe('behind');
    expect(statusForNode(node({ blockNumber: 979 }), context())).toBe('attention');
    expect(statusForNode(node({ latencyMs: 501 }), context())).toBe('attention');
    expect(statusForNode(node({ latencyMs: null, peers: null }), context())).toBe('healthy');
  });

  it('uses one offline rule consistently for attention', () => {
    const rules = { ...DEFAULT_OBSERVATORY_RULES, offline: false };
    expect(needsAttention('offline', rules)).toBe(false);
    expect(needsAttention('attention', rules)).toBe(true);
    expect(needsAttention('syncing', rules)).toBe(false);
  });
});

describe('observatory observed history', () => {
  it('excludes later observations and never attaches live history to an unmeasured SSR frame', () => {
    const observations: NodeObservation[] = [
      { at: NOW - 1_000, head: 999, peers: 10, rpc: 20 },
      { at: NOW + 1_000, head: 1_001, peers: 12, rpc: 25 },
    ];
    expect(captureObservations(observations, null)).toEqual([]);
    const captured = captureObservations(observations, NOW);
    expect(captured).toHaveLength(1);
    expect(captured[0]!.head).toBe(999);
    observations[0]!.head = 123;
    expect(captured[0]!.head).toBe(999);
  });

  it('bounds observations and rejects out-of-order/replayed delivery clocks', () => {
    const history = new Map<string, NodeObservation[]>();
    for (let i = 0; i < 120; i++) appendObservation(history, [node({ blockNumber: i })], NOW + i);
    const samples = history.get(observationKey(node()))!;
    expect(samples).toHaveLength(MAX_OBSERVATIONS_PER_NODE);
    expect(samples[0]!.head).toBe(30);
    appendObservation(history, [node({ blockNumber: 999_999 })], NOW + 119);
    appendObservation(history, [node({ blockNumber: 999_999 })], NOW - 1);
    expect(samples[samples.length - 1]!.head).toBe(119);
  });

  it('keeps null telemetry unknown and isolates same-name nodes on different chains', () => {
    const history = new Map<string, NodeObservation[]>();
    appendObservation(history, [node({ peers: null, latencyMs: null, blockNumber: null }), node({ chainId: 50 })], NOW);
    expect(history.size).toBe(2);
    expect(history.get('2040:xdc-node')![0]).toEqual({ at: NOW, head: null, peers: null, rpc: null });
  });

  it('caps the number of retained nodes', () => {
    const history = new Map<string, NodeObservation[]>();
    const fleet = Array.from({ length: MAX_HISTORY_NODES + 5 }, (_, i) => node({ name: `node-${i}` }));
    appendObservation(history, fleet, NOW);
    expect(history.size).toBe(MAX_HISTORY_NODES);
    expect(history.has('2040:node-0')).toBe(false);
    expect(history.has(`2040:node-${MAX_HISTORY_NODES + 4}`)).toBe(true);
  });
});

describe('observatory chart windows', () => {
  it('converts milliseconds once, preserves zero/null, and aligns the latest labels', () => {
    const payload = blocks();
    payload.charts['2040'] = { labels: [10, 11, 12, 13, 14], blockTime: [null, 2_000, 0], txCount: [null, 4, 0], gasUsed: [], difficulty: [] };
    expect(chartWindow(payload, 2040, 'blockTime')).toEqual({ labels: [10, 11, 12, 13, 14], values: [null, null, null, 2, 0] });
    expect(chartWindow(payload, 2040, 'txCount', 2)).toEqual({ labels: [13, 14], values: [4, 0] });
  });

  it('drops values older than the available labels and handles empty windows', () => {
    const payload = blocks();
    payload.charts['2040'] = { labels: [30, 31], blockTime: [9_000, 3_000, 2_000], txCount: [], gasUsed: [], difficulty: [] };
    expect(chartWindow(payload, 2040, 'blockTime')).toEqual({ labels: [30, 31], values: [3, 2] });
    expect(chartWindow(payload, 2040, 'blockTime', 0)).toEqual({ labels: [], values: [] });
    expect(chartWindow(null, 2040, 'blockTime')).toEqual({ labels: [], values: [] });
  });
});

describe('observatory scope and aggregation', () => {
  it('accepts exact safe positive network IDs and rejects ambiguous or unsafe input', () => {
    expect(parseNetworkScope(' 2040 ')).toBe(2040);
    for (const raw of [null, '', 'all', '0', '-1', '2e3', '2040.0', '2040x', '9007199254740993']) {
      expect(parseNetworkScope(raw)).toBe('all');
    }
  });

  it('computes medians from present finite samples without turning null into zero', () => {
    expect(median([null, undefined, NaN])).toBeNull();
    expect(median([null, 0, 10, 20])).toBe(10);
    expect(median([0, 10])).toBe(5);
  });
});
