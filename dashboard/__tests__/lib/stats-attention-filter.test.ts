/**
 * Tests for lib/stats-attention-filter.ts — #925 step 4, 'all'-mode
 * exceptions-first row filtering for StatsNodeTable.
 *
 * Two things this file exists to prove, per the epic's own non-negotiable:
 *   1. The converse stays reachable — a real failing/degraded/offline node
 *      appears in the filtered set (two false-alarm "fixes" made the alarm
 *      unreachable this month; see 'converse stays reachable' below).
 *   2. An all-unmeasured (here: all-dormant, i.e. no verdict computed at
 *      all) fleet does NOT render as an earned all-clear — see 'the
 *      dangerous case' below.
 */
import { describe, it, expect } from 'vitest';
import {
  filterNodesNeedingAttention,
  attentionListDataState,
  dormantNodeReason,
  groupDormantReasons,
  type NodeVerdictLookup,
} from '@/lib/stats-attention-filter';
import type { StatsNode } from '@/lib/hooks/useWebSocket';
import type { NodeVerdict } from '@/lib/stats-underperformance';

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

const atHead: NodeVerdict = { state: 'at-head', score: 100, components: {} as never };
const syncing: NodeVerdict = { state: 'syncing', score: 20, components: {} as never };
const degraded: NodeVerdict = { state: 'degraded', score: 55, components: {} as never };
const failing: NodeVerdict = { state: 'failing', score: 10, components: {} as never };
const offline: NodeVerdict = { state: 'offline', reason: 'node has not reported within the freshness window (is_active = false)' };
const unmeasured: NodeVerdict = { state: 'unmeasured', reason: 'not enough history to establish a baseline for this node' };

describe('filterNodesNeedingAttention', () => {
  it('lists failing, degraded, offline and unmeasured nodes; counts healthy ones instead of listing them', () => {
    const nodes = [
      makeNode({ name: 'healthy-1' }),
      makeNode({ name: 'healthy-2' }),
      makeNode({ name: 'degraded-1' }),
      makeNode({ name: 'failing-1' }),
      makeNode({ name: 'offline-1' }),
      makeNode({ name: 'unmeasured-1' }),
    ];
    const verdictByName: Record<string, NodeVerdict> = {
      'healthy-1': atHead,
      'healthy-2': atHead,
      'degraded-1': degraded,
      'failing-1': failing,
      'offline-1': offline,
      'unmeasured-1': unmeasured,
    };
    const getVerdict: NodeVerdictLookup = (n) => verdictByName[n.name] ?? null;

    const result = filterNodesNeedingAttention(nodes, getVerdict);

    expect(result.attentionNodes.map((n) => n.name).sort()).toEqual(
      ['degraded-1', 'failing-1', 'offline-1', 'unmeasured-1'].sort()
    );
    expect(result.healthyCount).toBe(2);
    expect(result.syncingCount).toBe(0);
    expect(result.dormantCount).toBe(0);
    expect(result.totalCount).toBe(6);
  });

  // #954 R1 — a converging node is counted separately, never listed as an
  // exception and never folded into healthyCount (it is not yet at head).
  it('counts syncing nodes separately — never listed, never folded into healthyCount', () => {
    const nodes = [makeNode({ name: 'healthy' }), makeNode({ name: 'bulk-syncing' })];
    const getVerdict: NodeVerdictLookup = (n) => (n.name === 'healthy' ? atHead : syncing);

    const result = filterNodesNeedingAttention(nodes, getVerdict);

    expect(result.attentionNodes).toEqual([]);
    expect(result.healthyCount).toBe(1);
    expect(result.syncingCount).toBe(1);
    expect(result.totalCount).toBe(2);
  });

  // ── The converse: a failing node must always be reachable ──────────────
  it('converse stays reachable — a real failing node appears in the filtered view, never swallowed', () => {
    const nodes = [makeNode({ name: 'healthy' }), makeNode({ name: 'xone-prod-validator-0xcd0775' })];
    const getVerdict: NodeVerdictLookup = (n) => (n.name === 'healthy' ? atHead : failing);

    const result = filterNodesNeedingAttention(nodes, getVerdict);

    expect(result.attentionNodes).toHaveLength(1);
    expect(result.attentionNodes[0]!.name).toBe('xone-prod-validator-0xcd0775');
  });

  it('treats a dormant node (verdict === null) as neither healthy nor an exception', () => {
    const nodes = [makeNode({ name: 'no-context', chainId: 999999 })];
    const getVerdict: NodeVerdictLookup = () => null;

    const result = filterNodesNeedingAttention(nodes, getVerdict);

    expect(result.attentionNodes).toHaveLength(0);
    expect(result.healthyCount).toBe(0);
    expect(result.dormantCount).toBe(1);
  });

  it('returns empty/zero counts for an empty node list', () => {
    const result = filterNodesNeedingAttention([], () => null);
    expect(result.attentionNodes).toEqual([]);
    expect(result.healthyCount).toBe(0);
    expect(result.dormantCount).toBe(0);
    expect(result.totalCount).toBe(0);
  });
});

describe('dormantNodeReason', () => {
  it('names "no chain id" when the node itself reported none', () => {
    expect(dormantNodeReason({ chainId: null })).toMatch(/reported no chain id/);
  });

  it('names the specific chain whose verdict context is missing', () => {
    expect(dormantNodeReason({ chainId: 34093 })).toMatch(/chain 34093/);
    expect(dormantNodeReason({ chainId: 34093 })).toMatch(/verdict context has not been computed/);
  });

  it('never uses the rejected "not available"/"no data" wording', () => {
    expect(dormantNodeReason({ chainId: 50 })).not.toMatch(/not available/i);
    expect(dormantNodeReason({ chainId: 50 })).not.toMatch(/no data/i);
    expect(dormantNodeReason({ chainId: null })).not.toMatch(/not available/i);
    expect(dormantNodeReason({ chainId: null })).not.toMatch(/no data/i);
  });
});

describe('groupDormantReasons', () => {
  it('groups by distinct reason and counts occurrences, most common first', () => {
    const nodes = [
      makeNode({ name: 'a', chainId: 34093 }),
      makeNode({ name: 'b', chainId: 34093 }),
      makeNode({ name: 'c', chainId: null }),
    ];
    const groups = groupDormantReasons(nodes, () => null);
    expect(groups).toHaveLength(2);
    expect(groups[0]!.count).toBe(2);
    expect(groups[0]!.reason).toMatch(/chain 34093/);
    expect(groups[1]!.count).toBe(1);
    expect(groups[1]!.reason).toMatch(/no chain id/);
  });

  it('excludes non-dormant nodes from the grouping', () => {
    const nodes = [makeNode({ name: 'measured' })];
    const groups = groupDormantReasons(nodes, () => atHead);
    expect(groups).toEqual([]);
  });
});

// ===========================================================================
// attentionListDataState — the non-negotiable three-way (four, counting
// `ready`) empty-state contract.
// ===========================================================================
describe('attentionListDataState', () => {
  it('is `loading` when there are no nodes at all', () => {
    const state = attentionListDataState({ attentionNodes: [], healthyCount: 0, syncingCount: 0, dormantCount: 0, totalCount: 0 });
    expect(state.status).toBe('loading');
  });

  it('is `ready` whenever there is at least one row to show, regardless of other counts', () => {
    const state = attentionListDataState({
      attentionNodes: [makeNode()],
      healthyCount: 5,
      syncingCount: 0,
      dormantCount: 3,
      totalCount: 9,
    });
    expect(state.status).toBe('ready');
  });

  it('is a POSITIVELY-EARNED `empty` (all-clear) only when every node resolved healthy and none were dormant', () => {
    const state = attentionListDataState({
      attentionNodes: [],
      healthyCount: 74,
      syncingCount: 0,
      dormantCount: 0,
      totalCount: 74,
    });
    expect(state.status).toBe('empty');
  });

  // ── The dangerous case this whole module exists to prevent ─────────────
  it('THE DANGEROUS CASE: an all-dormant/all-unmeasured fleet is NEVER rendered as all-clear', () => {
    // The verdict engine can legitimately produce no verdict at all for
    // every node in a window (chainVerdictContext not yet built for any
    // chain — see the file header). attentionNodes is empty (nothing was
    // POSITIVELY confirmed to need attention) AND healthyCount is also 0
    // (nothing was POSITIVELY confirmed healthy either) — a naive
    // `attentionNodes.length === 0` check would print "all clear". This
    // must instead read 'unmeasured', with a reason, never 'empty'.
    const state = attentionListDataState({
      attentionNodes: [],
      healthyCount: 0,
      syncingCount: 0,
      dormantCount: 81,
      totalCount: 81,
    });
    expect(state.status).not.toBe('empty');
    expect(state.status).toBe('unmeasured');
    if (state.status === 'unmeasured') {
      expect(state.reason).toMatch(/81 of 81/);
      expect(state.reason).not.toMatch(/not available/i);
      expect(state.reason).not.toMatch(/^no data/i);
    }
  });

  it('is `unmeasured` (not all-clear) even when only SOME nodes are dormant and the rest are healthy', () => {
    const state = attentionListDataState({
      attentionNodes: [],
      healthyCount: 70,
      syncingCount: 0,
      dormantCount: 4,
      totalCount: 74,
    });
    expect(state.status).toBe('unmeasured');
  });

  it('handles the singular "1 of 1" grammatically', () => {
    const state = attentionListDataState({ attentionNodes: [], healthyCount: 0, syncingCount: 0, dormantCount: 1, totalCount: 1 });
    expect(state.status).toBe('unmeasured');
    if (state.status === 'unmeasured') {
      expect(state.reason).toMatch(/1 of 1 node /);
    }
  });
});
