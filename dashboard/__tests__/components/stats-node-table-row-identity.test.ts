/**
 * #879 regression guard — "the node online status indicator flickers across
 * all networks".
 *
 * Root cause (established by reading, not guessing — see the PR body):
 * StatsNodeTable's `<tr>` key was `${node.name}-${node.ip ?? idx}-${flashGen}`,
 * built independently of `nodeRowKey` from lib/stats-freshness.ts even though
 * the component already computed `nodeRowKey(node)` two lines above (for the
 * flash/diff bookkeeping) and never used it as the actual React key. Two
 * defects compounded:
 *
 *  1. The key omitted chainId, so it was exactly as collision-prone as the
 *     string #848 fixed. #848's fix only touched `nodeRowKey` in
 *     lib/stats-freshness.ts — it never reached this file's `<tr key=...>`,
 *     so the actual reconciliation identity React uses was never fixed.
 *  2. It appended `flashGen`, a counter that increments whenever
 *     diffChangedNodeKeys sees a blockNumber/peers/pending change for that
 *     row — i.e. on almost every ~10s WS push, for almost every healthy
 *     active node (block height keeps climbing). That forces React to
 *     unmount and remount nearly every `<tr>` on nearly every push.
 *
 * Combined, two nodes colliding on name+ip (masked anon IPs; #848 measured 26
 * such live collisions) but differing by chainId — and, critically, by
 * `active`/`syncing` state — could receive an IDENTICAL key whenever their
 * independent flashGen counters coincided. React then reused one DOM
 * position for two logically different nodes, and as the block-number sort
 * reordered rows, that shared position's rendered status swapped between the
 * two nodes' states across successive pushes: exactly "the online status
 * indicator flickers", with peers/latency/block continuing to update
 * normally, matching the reporter's description.
 *
 * The fix: the `<tr>` key is `nodeRowKey(node)` — stable, chainId-
 * disambiguated, never touched by flashGen. The one-shot flash animation is
 * replayed via a forced reflow inside NodeTableRow instead of a remount.
 *
 * This file pins both halves: (a) the source no longer builds the row key
 * from the old ad hoc string, and (b) nodeRowKey itself stays unique and
 * stable across exactly the collision shape that broke, including when the
 * colliding nodes have different online/offline status.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { nodeRowKey } from '@/lib/stats-freshness';
import type { StatsNode } from '@/lib/hooks/useWebSocket';

const COMPONENT_PATH = join(__dirname, '../../components/stats/StatsNodeTable.tsx');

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

describe('#879 StatsNodeTable row key source guard', () => {
  const source = readFileSync(COMPONENT_PATH, 'utf8');

  it('never rebuilds the row identity from name/ip/flashGen', () => {
    // The exact buggy JSX attribute that shipped in #715 (RT-UI-2) and
    // survived #848 unnoticed (this file's own doc comments may reference
    // the string in prose, so match on the `key={` prefix specifically —
    // that is what actually feeds React's reconciliation, not a comment).
    expect(source).not.toContain('key={`${node.name}-${node.ip ?? idx}-${flashGen}`}');
    expect(source).not.toMatch(/key=\{[^}]*flashGen[^}]*\}/);
  });

  it('keys each row with nodeRowKey, not a locally-built string', () => {
    expect(source).toContain('key={rowKey}');
    expect(source).toContain('const rowKey = nodeRowKey(node);');
  });
});

describe('#879 nodeRowKey uniqueness under the exact flicker-causing collision', () => {
  it('gives two same-name/same-masked-ip nodes on different chains distinct keys even when one is offline and the other online', () => {
    // This is the shape that would have shared a key under the old
    // `${name}-${ip}-${flashGen}` scheme whenever both nodes' independently
    // tracked flashGen counters happened to coincide (very likely for two
    // busy nodes, since both are 0, then 1, then 2, ... in step much of the
    // time). Different active status is exactly what makes the resulting
    // symptom "the status flickers" rather than something more benign.
    const online = node({ name: 'dup-node', chainId: 50, ip: null, active: true });
    const offline = node({ name: 'dup-node', chainId: 51, ip: null, active: false });

    expect(nodeRowKey(online)).not.toBe(nodeRowKey(offline));
  });

  it('stays the same key across a push where blockNumber/peers/pending change (the routine case that used to retrigger flashGen-in-key remounts)', () => {
    const before = node({ name: 'stable', chainId: 50, blockNumber: 100, peers: 8, pending: 3, active: true });
    const after = node({ name: 'stable', chainId: 50, blockNumber: 101, peers: 9, pending: 1, active: true });
    // Same identity fields -> same key, regardless of how much telemetry moved.
    expect(nodeRowKey(after)).toBe(nodeRowKey(before));
  });

  it('a fleet-scale collision fixture (10 names x 3 chains, masked IPs, mixed active status) yields fully unique keys', () => {
    const rows: StatsNode[] = [];
    for (let i = 0; i < 10; i++) {
      for (const chainId of [50, 51, 5151]) {
        rows.push(node({ name: `node-${i}`, chainId, ip: null, active: (i + chainId) % 2 === 0 }));
      }
    }
    expect(new Set(rows.map(nodeRowKey)).size).toBe(rows.length);
  });
});
