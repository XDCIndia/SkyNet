/**
 * Unit tests for lib/node-source.ts (peer vs agent-managed classification —
 * refs #852, #837, #814).
 */

import { describe, it, expect } from 'vitest';
import {
  deriveNodeSource,
  nodeSourceInfo,
  describeNodeSource,
  presentAgentOnlyMetric,
  countNodesBySource,
  formatNodeCountSummary,
  nodeSourceKey,
  fetchManagedNodeKeys,
  MANAGED_NODE_KEYS_SQL,
  METRIC_PLACEHOLDER,
  NOT_APPLICABLE_TOOLTIP,
  NO_DATA_TOOLTIP,
} from '@/lib/node-source';

describe('deriveNodeSource', () => {
  it('classifies a node with an api_keys row as managed', () => {
    expect(deriveNodeSource(true)).toBe('managed');
  });

  it('classifies a node without an api_keys row as a peer', () => {
    expect(deriveNodeSource(false)).toBe('peer');
  });
});

describe('nodeSourceInfo / describeNodeSource', () => {
  it('describes managed nodes distinctly from peers', () => {
    const managed = nodeSourceInfo('managed');
    const peer = nodeSourceInfo('peer');
    expect(managed.label).not.toBe(peer.label);
    expect(managed.description).not.toBe(peer.description);
    expect(describeNodeSource(true)).toEqual(managed);
    expect(describeNodeSource(false)).toEqual(peer);
  });
});

describe('presentAgentOnlyMetric', () => {
  const fmt = (v: number) => `${v}%`;

  it('reads a peer as not_applicable, never as 0 or empty, regardless of value', () => {
    // Even if a stray value is present, a peer render is always N/A — the
    // ethstats protocol structurally cannot carry this metric.
    const withValue = presentAgentOnlyMetric('peer', 42, fmt);
    const withNull = presentAgentOnlyMetric('peer', null, fmt);
    const withUndefined = presentAgentOnlyMetric('peer', undefined, fmt);

    for (const result of [withValue, withNull, withUndefined]) {
      expect(result.availability).toBe('not_applicable');
      expect(result.display).toBe(METRIC_PLACEHOLDER);
      expect(result.tooltip).toBe(NOT_APPLICABLE_TOOLTIP);
      expect(result.display).not.toBe('0');
      expect(result.display).not.toBe('');
    }
  });

  it('reads a managed node with no reported value as no_data, distinct from not_applicable', () => {
    const result = presentAgentOnlyMetric('managed', null, fmt);
    expect(result.availability).toBe('no_data');
    expect(result.display).toBe(METRIC_PLACEHOLDER);
    expect(result.tooltip).toBe(NO_DATA_TOOLTIP);
    expect(result.tooltip).not.toBe(NOT_APPLICABLE_TOOLTIP);
  });

  it('reads a managed node with a real value as the formatted value, including a real zero', () => {
    const zero = presentAgentOnlyMetric('managed', 0, fmt);
    expect(zero.availability).toBe('value');
    expect(zero.display).toBe('0%');

    const nonZero = presentAgentOnlyMetric('managed', 85, fmt);
    expect(nonZero.availability).toBe('value');
    expect(nonZero.display).toBe('85%');
  });
});

describe('countNodesBySource / formatNodeCountSummary', () => {
  it('tallies managed vs peers without mixing the populations', () => {
    const nodes = [
      { hasApiKey: true },
      { hasApiKey: false },
      { hasApiKey: false },
      { hasApiKey: false },
    ];
    const counts = countNodesBySource(nodes);
    expect(counts).toEqual({ total: 4, managed: 1, peers: 3 });
    expect(formatNodeCountSummary(counts)).toBe('4 nodes (1 managed / 3 peers)');
  });

  it('handles an all-peer fleet (no managed nodes at all)', () => {
    const counts = countNodesBySource([{ hasApiKey: false }, { hasApiKey: false }]);
    expect(counts).toEqual({ total: 2, managed: 0, peers: 2 });
  });

  it('handles an empty node list', () => {
    expect(countNodesBySource([])).toEqual({ total: 0, managed: 0, peers: 0 });
  });
});

describe('nodeSourceKey', () => {
  it('joins name and chainId with a separator', () => {
    expect(nodeSourceKey('gp5-109-mainnet', 50)).toBe('gp5-109-mainnet|50');
  });

  it('normalizes a null/undefined chainId to an empty segment (stable, not "null"/"undefined")', () => {
    expect(nodeSourceKey('foo', null)).toBe('foo|');
    expect(nodeSourceKey('foo', undefined)).toBe('foo|');
  });
});

describe('fetchManagedNodeKeys', () => {
  it('is stable — classifies consistently across repeated calls, including a node with no metrics at all', async () => {
    // Simulates the DB: only nodes with an api_keys row come back from
    // MANAGED_NODE_KEYS_SQL, regardless of whether they've ever reported a
    // node_metrics row (the query never touches node_metrics).
    const query = async (text: string) => {
      expect(text).toBe(MANAGED_NODE_KEYS_SQL);
      return {
        rows: [
          { name: 'test-huge-network', chain_id: 9821720740 }, // silent, 0 metrics rows
          { name: 'gp5-109-mainnet', chain_id: 50 },
        ],
      };
    };

    const keysA = await fetchManagedNodeKeys(query);
    const keysB = await fetchManagedNodeKeys(query);

    expect(keysA).toEqual(keysB);
    expect(keysA.has(nodeSourceKey('test-huge-network', 9821720740))).toBe(true);
    expect(keysA.has(nodeSourceKey('gp5-109-mainnet', 50))).toBe(true);
    // An ethstats peer name never appears in the managed set.
    expect(keysA.has(nodeSourceKey('geth-apothem-167.235.13.113', 51))).toBe(false);
  });
});
