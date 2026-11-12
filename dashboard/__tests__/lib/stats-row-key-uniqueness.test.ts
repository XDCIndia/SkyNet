import { describe, it, expect } from 'vitest';
import { nodeRowKey, diffChangedNodeKeys } from '@/lib/stats-freshness';
import type { StatsNode } from '@/lib/hooks/useWebSocket';

/**
 * #848 regression guard — the /stats node table grew unbounded on every WS push.
 *
 * Root cause was a non-unique React key. `nodeRowKey` was `${name}|${ip ?? ''}`,
 * but /stats serves the ANONYMOUS payload where IPs are masked: measured against
 * the live socket, 156 entries carried 13 distinct `ip` values, most null. The
 * key therefore collapsed to the node name — and names collide, because the same
 * operator runs a same-named node on several chains. 156 entries produced 130
 * distinct keys, one name appearing 3 times.
 *
 * Duplicate keys break React reconciliation, leaving stale rows in the DOM while
 * the footer (derived from array length, not the DOM) stayed correct. Hence the
 * report: rows past 300, only ~24 unique names, footer still "1-25 of 152".
 *
 * These tests pin uniqueness on the shape that actually broke, so a future
 * change to the key or to the anon payload's masking cannot silently
 * reintroduce it.
 */

function node(partial: Partial<StatsNode>): StatsNode {
  return {
    name: 'n',
    chainId: 50,
    network: 'chain-50',
    ip: null,
    blockNumber: 1,
    peers: 1,
    pending: 0,
    active: true,
    ...partial,
  } as StatsNode;
}

describe('#848 nodeRowKey uniqueness', () => {
  it('distinguishes the same node name on different chains', () => {
    // The exact live collision: one name, three chains, masked IPs.
    const rows = [
      node({ name: 'XDC-v2.7.1-stable-Anils-Quantum-Pro-Max-MasterNode', chainId: 50, ip: null }),
      node({ name: 'XDC-v2.7.1-stable-Anils-Quantum-Pro-Max-MasterNode', chainId: 51, ip: null }),
      node({ name: 'XDC-v2.7.1-stable-Anils-Quantum-Pro-Max-MasterNode', chainId: 5151, ip: null }),
    ];
    const keys = rows.map(nodeRowKey);
    expect(
      new Set(keys).size,
      'duplicate React keys break reconciliation and leave stale rows in the DOM (#848)'
    ).toBe(rows.length);
  });

  it('stays unique when every IP is masked to null — the /stats anon case', () => {
    // 30 nodes, 10 names x 3 chains, no IP information at all.
    const rows: StatsNode[] = [];
    for (let i = 0; i < 10; i++) {
      for (const chainId of [50, 51, 5151]) {
        rows.push(node({ name: `node-${i}`, chainId, ip: null }));
      }
    }
    expect(new Set(rows.map(nodeRowKey)).size).toBe(rows.length);
  });

  it('still distinguishes distinct IPs on the same chain (authenticated payload)', () => {
    const rows = [
      node({ name: 'same', chainId: 50, ip: '1.2.3.4' }),
      node({ name: 'same', chainId: 50, ip: '5.6.7.8' }),
    ];
    expect(new Set(rows.map(nodeRowKey)).size).toBe(2);
  });

  it('is stable across pushes for an unchanged node, so flash/diff still works', () => {
    const before = node({ name: 'a', chainId: 50, blockNumber: 10 });
    const after = node({ name: 'a', chainId: 50, blockNumber: 11 });
    expect(nodeRowKey(after)).toBe(nodeRowKey(before));

    // A routine block advance is not a flash-worthy change; a state change
    // (going offline) is, keyed identically.
    expect(diffChangedNodeKeys([before], [after]).size).toBe(0);
    const offline = node({ name: 'a', chainId: 50, blockNumber: 11, active: false });
    expect(diffChangedNodeKeys([before], [offline]).has(nodeRowKey(after))).toBe(true);
  });

  it('a same-named node on another chain is not treated as the first one changing', () => {
    // Before the fix these shared a key, so chain B's telemetry looked like
    // chain A's row flashing — wrong row highlighted, and worse, reconciliation
    // confusion between them.
    const chainA = node({ name: 'dup', chainId: 50, blockNumber: 100 });
    const chainB = node({ name: 'dup', chainId: 51, blockNumber: 900 });
    expect(nodeRowKey(chainA)).not.toBe(nodeRowKey(chainB));

    const changed = diffChangedNodeKeys([chainA], [chainA, chainB]);
    // chainB is new; chainA did not change.
    expect(changed.has(nodeRowKey(chainB))).toBe(true);
    expect(changed.has(nodeRowKey(chainA))).toBe(false);
  });
});
