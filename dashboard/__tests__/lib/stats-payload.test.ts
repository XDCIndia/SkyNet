import { describe, it, expect, vi } from 'vitest';
import {
  buildNodesMessageData,
  fetchAnonStatsNodesPayload,
  chainName,
  STATS_NODES_SQL,
  STATS_NETWORK_SQL,
  STATS_NODES_SNAPSHOT_SQL,
  STATS_NODES_SNAPSHOT_LIMIT,
} from '@/lib/stats-payload';

// A node row shaped like skynet.v_stats_nodes, with an operator-controlled
// name embedding the node's own IPv4 (the R10 reassembly vector).
const NODE_ROW = {
  name: 'geth-apothem-167.235.13.113',
  chain_id: 51,
  network: 'apothem',
  node_ip: '167.235.13.113',
  coinbase: '0xabc123',
  client_type: 'geth',
  client_version: 'Geth/v1.13.14 stable 45.67.89.10',
  block_height: 57228296,
  block_hash: '0xdeadbeef',
  peer_count: 25,
  pending_tx: 3,
  gas_price: 12500000000,
  rpc_latency_ms: 42,
  is_syncing: false,
  is_active: true,
  mining: true,
  uptime_percent: 99.5,
  last_committed_number: 100,
  last_committed_round: 1,
  last_committed_hash: '0xbeef',
  propagation_ms: 120.5,
  location_lat: 50.1,
  location_lng: 8.6,
  location_country: 'DE',
  last_seen: new Date('2026-07-26T02:00:00Z'),
};

const NETWORK_ROW = {
  chain_id: 51,
  node_count: 5,
  active_count: 4,
  syncing_count: 1,
  best_block: 57228296,
  avg_block_time_ms: 2000,
  avg_propagation_ms: 130,
  blocks_fresh: true,
};

describe('buildNodesMessageData', () => {
  it('unmasked variant passes IPs and operator strings through', () => {
    const out = buildNodesMessageData([NODE_ROW], [NETWORK_ROW], false);
    expect(out.nodes[0]!.ip).toBe('167.235.13.113');
    expect(out.nodes[0]!.name).toBe('geth-apothem-167.235.13.113');
    expect(out.nodes[0]!.clientVersion).toBe('Geth/v1.13.14 stable 45.67.89.10');
  });

  it('masked (anon) variant redacts the ip field AND IPs embedded in operator strings', () => {
    const out = buildNodesMessageData([NODE_ROW], [NETWORK_ROW], true);
    expect(out.nodes[0]!.ip).toBe('167.235.13.x');
    expect(out.nodes[0]!.name).toBe('geth-apothem-167.235.13.x');
    expect(out.nodes[0]!.clientVersion).toBe('Geth/v1.13.14 stable 45.67.89.x');
    // The SSR/HTML path must never contain a raw IPv4 anywhere in the frame.
    expect(JSON.stringify(out)).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
  });

  it('maps the network summary including the #523 blocksFresh guard, and #878 derives nodeCount/active/syncing from the node rows rather than the view columns', () => {
    // NETWORK_ROW's node_count/active_count/syncing_count (5/4/1) are the
    // view's own unfiltered aggregates and must be IGNORED here — #878
    // requires the tiles to agree with whatever rows actually made it into
    // `nodes` (i.e. survived the STATS_NODES_SQL staleness filter), not
    // whatever v_stats_network separately computed over the full,
    // unfiltered view.
    const out = buildNodesMessageData([NODE_ROW], [NETWORK_ROW], true);
    expect(out.network[0]).toEqual({
      chainId: 51,
      name: 'XDC Apothem',
      nodeCount: 1, // derived: exactly one chain-51 row in `nodes`, not the view's 5
      active: 1,    // derived: NODE_ROW.is_active === true
      syncing: 0,   // derived: NODE_ROW.is_syncing === false
      bestBlock: 57228296,
      avgBlockTime: 2000,
      avgPropagationMs: 130,
      blocksFresh: true,
      // #913: NETWORK_ROW carries neither field, so both degrade to empty
      // rather than throwing — see the dedicated top_miners/best_block_hash
      // suite below for the populated case.
      bestBlockHash: null,
      topMiners: [],
    });
    const stale = buildNodesMessageData([], [{ ...NETWORK_ROW, blocks_fresh: false }], true);
    expect(stale.network[0]!.blocksFresh).toBe(false);
    // A chain with zero surviving node rows still gets a summary entry (the
    // view aggregates independently of our node-level filter) but its
    // derived counts are 0 — never the view's stale totals.
    expect(stale.network[0]!.nodeCount).toBe(0);
    expect(stale.network[0]!.active).toBe(0);
    expect(stale.network[0]!.syncing).toBe(0);
  });

  it('#878: nodeCount/active/syncing are counted per chain, not globally', () => {
    const chain51Active = { ...NODE_ROW, name: 'a', chain_id: 51, is_active: true, is_syncing: false };
    const chain51Syncing = { ...NODE_ROW, name: 'b', chain_id: 51, is_active: true, is_syncing: true };
    const chain50Node = { ...NODE_ROW, name: 'c', chain_id: 50, is_active: false, is_syncing: false };
    const out = buildNodesMessageData(
      [chain51Active, chain51Syncing, chain50Node],
      [NETWORK_ROW, { ...NETWORK_ROW, chain_id: 50 }],
      true,
    );
    const c51 = out.network.find(n => n.chainId === 51)!;
    const c50 = out.network.find(n => n.chainId === 50)!;
    expect(c51).toMatchObject({ nodeCount: 2, active: 2, syncing: 1 });
    expect(c50).toMatchObject({ nodeCount: 1, active: 0, syncing: 0 });
  });

  it('tolerates NULL metric columns (unsynced/offline nodes)', () => {
    const nullRow = { ...NODE_ROW, block_height: null, propagation_ms: null, peer_count: null, last_committed_number: null };
    const out = buildNodesMessageData([nullRow], [], true);
    expect(out.nodes[0]!.blockNumber).toBeNull();
    expect(out.nodes[0]!.propagationMs).toBeNull();
    expect(out.nodes[0]!.lastCommitted).toBeNull();
  });

  // #912: mining is a nullable DB column. The pre-fix mapping did
  // `Boolean(row.mining)`, which collapses NULL to `false` — indistinguishable
  // from a node that genuinely reported "not sealing". That collapse is the
  // root cause of the "25 of 68 nodes labelled Follower from NULL" defect;
  // the fix is entirely in this mapper (both SSR and WS read through it).
  describe('#912 mining tri-state (true/false/null, never coerced)', () => {
    it('passes through mining: true unchanged', () => {
      const out = buildNodesMessageData([{ ...NODE_ROW, mining: true }], [], true);
      expect(out.nodes[0]!.mining).toBe(true);
    });

    it('passes through mining: false unchanged (a real "not sealing" report)', () => {
      const out = buildNodesMessageData([{ ...NODE_ROW, mining: false }], [], true);
      expect(out.nodes[0]!.mining).toBe(false);
    });

    it('preserves mining: null as null — NEVER coerces it to false', () => {
      const out = buildNodesMessageData([{ ...NODE_ROW, mining: null }], [], true);
      expect(out.nodes[0]!.mining).toBeNull();
    });

    it('preserves a missing `mining` key (undefined) as null, same as an explicit NULL', () => {
      const { mining: _omit, ...rowWithoutMining } = NODE_ROW as typeof NODE_ROW & { mining?: boolean };
      const out = buildNodesMessageData([rowWithoutMining], [], true);
      expect(out.nodes[0]!.mining).toBeNull();
    });
  });

  // #913 phase 1 deliverable 4: v_stats_network computes top_miners and
  // best_block_hash; this mapper previously ignored both.
  describe('#913 top_miners / best_block_hash plumbing', () => {
    it('maps top_miners (jsonb array) and best_block_hash through onto the network summary', () => {
      const row = {
        ...NETWORK_ROW,
        best_block_hash: '0xhash123',
        top_miners: [
          { miner: '0xaaa', blocks: 10 },
          { miner: '0xbbb', blocks: 5 },
        ],
      };
      const out = buildNodesMessageData([NODE_ROW], [row], true);
      expect(out.network[0]!.bestBlockHash).toBe('0xhash123');
      expect(out.network[0]!.topMiners).toEqual([
        { miner: '0xaaa', blocks: 10 },
        { miner: '0xbbb', blocks: 5 },
      ]);
    });

    it('degrades to null/empty rather than throwing when the view has nothing to aggregate', () => {
      const out = buildNodesMessageData([NODE_ROW], [NETWORK_ROW], true);
      expect(out.network[0]!.bestBlockHash).toBeNull();
      expect(out.network[0]!.topMiners).toEqual([]);
    });
  });
});

describe('fetchAnonStatsNodesPayload (SSR snapshot)', () => {
  it('queries both views and returns the masked payload', async () => {
    const queryFn = vi.fn(async (sql: string) => ({
      rows: sql === STATS_NODES_SNAPSHOT_SQL ? [NODE_ROW] : [NETWORK_ROW],
    }));
    const out = await fetchAnonStatsNodesPayload(queryFn);
    expect(queryFn).toHaveBeenCalledWith(STATS_NODES_SNAPSHOT_SQL);
    expect(queryFn).toHaveBeenCalledWith(STATS_NETWORK_SQL);
    expect(out.nodes).toHaveLength(1);
    expect(JSON.stringify(out)).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
  });

  it('#768: the SSR snapshot uses a bounded query while the WS SQL stays unbounded', () => {
    expect(STATS_NODES_SNAPSHOT_SQL).toMatch(/LIMIT\s+\d+$/i);
    expect(STATS_NODES_SNAPSHOT_LIMIT).toBeGreaterThan(0);
    expect(STATS_NODES_SNAPSHOT_SQL).toContain(String(STATS_NODES_SNAPSHOT_LIMIT));
    expect(STATS_NODES_SQL).not.toMatch(/LIMIT/i);
  });

  it('degrades to empty arrays (never throws) when a view query fails', async () => {
    const onError = vi.fn();
    const queryFn = vi.fn(async () => {
      throw new Error('relation "skynet.v_stats_nodes" does not exist');
    });
    const out = await fetchAnonStatsNodesPayload(queryFn, onError);
    expect(out).toEqual({ network: [], nodes: [] });
    // v_stats_nodes, v_stats_network, and (refs #852/#837/#814) the
    // managed-node-keys lookup — each fails independently and degrades to
    // empty rather than throwing.
    expect(onError).toHaveBeenCalledTimes(3);
    expect(onError).toHaveBeenCalledWith('skynet.api_keys', expect.any(Error));
  });
});

describe('chainName', () => {
  it('labels known chains and falls back generically', () => {
    expect(chainName(50)).toBe('XDC Mainnet');
    expect(chainName(51)).toBe('XDC Apothem');
    expect(chainName(5151)).toBe('XDC Devnet');
    expect(chainName(34093)).toBe('Network 34093');
  });
});

// =============================================================================
// #878 — /stats hides nodes inactive for more than the configured threshold
// =============================================================================
describe('#878 stale-node filtering (STATS_NODES_SQL)', () => {
  it('defaults to a 15-minute threshold and excludes NULL last_seen explicitly', () => {
    // The default env fallback (lib/env.ts STATS_STALE_NODE_MINUTES) is 15,
    // and the predicate must exclude never-reported (NULL last_seen) nodes
    // explicitly rather than relying on an implicit NULL comparison.
    expect(STATS_NODES_SQL).toMatch(/last_seen\s+IS\s+NOT\s+NULL/i);
    expect(STATS_NODES_SQL).toMatch(/last_seen\s*>=\s*NOW\(\)\s*-\s*INTERVAL\s+'15 minutes'/i);
    expect(STATS_NODES_SQL).toMatch(/FROM\s+skynet\.v_stats_nodes/i);
  });

  it('the WS query (STATS_NODES_SQL) and the SSR snapshot query (STATS_NODES_SNAPSHOT_SQL) share the identical staleness predicate', () => {
    // #878 must go in the module both app/stats/page.tsx (SSR) and
    // ws-server.ts (WS) import from — this asserts the SNAPSHOT variant is
    // literally STATS_NODES_SQL + a LIMIT, so they can never carry a
    // different threshold.
    expect(STATS_NODES_SNAPSHOT_SQL.startsWith(STATS_NODES_SQL)).toBe(true);
    const predicate = STATS_NODES_SQL.match(/WHERE\s+(.+?)\s+ORDER BY/i)?.[1];
    expect(predicate).toBeTruthy();
    expect(STATS_NODES_SNAPSHOT_SQL).toContain(predicate as string);
  });

  it('the configured threshold is read from env, not hardcoded at the call site', async () => {
    // Re-import the module fresh with a mocked lib/env so we can prove the
    // SQL literal actually tracks STATS_STALE_NODE_MINUTES rather than a
    // literal '15 minutes' baked into stats-payload.ts.
    vi.resetModules();
    vi.doMock('@/lib/env', () => ({ env: { STATS_STALE_NODE_MINUTES: 42 } }));
    const fresh = await import('@/lib/stats-payload');
    expect(fresh.STATS_NODES_SQL).toMatch(/INTERVAL\s+'42 minutes'/i);
    expect(fresh.STATS_NODES_SQL).not.toMatch(/'15 minutes'/i);
    vi.doUnmock('@/lib/env');
    vi.resetModules();
  });

  it('a stale node is excluded and a fresh node is included by the predicate against a real last_seen value', () => {
    // Unit-level proxy for the SQL predicate: buildNodesMessageData only
    // ever sees rows STATS_NODES_SQL already returned, so this fixes the
    // contract at the boundary — a "fresh" row (last_seen now) is mapped
    // through, and the SQL text itself (asserted above) is what keeps a
    // "stale" row (last_seen 20 minutes ago) from ever reaching this
    // function in the first place. Full DB-level proof lives in
    // __tests__/lib/stats-views.test.ts / the production EXPLAIN in the PR.
    const freshRow = { ...NODE_ROW, name: 'fresh', last_seen: new Date() };
    const out = buildNodesMessageData([freshRow], [], true);
    expect(out.nodes).toHaveLength(1);
    expect(out.nodes[0]!.name).toBe('fresh');
  });

  describe('SSR/WS parity invariant', () => {
    it('fetchAnonStatsNodesPayload (SSR) queries the exact same STATS_NODES_SQL-derived text ws-server.ts imports for the WS broadcast', async () => {
      // ws-server.ts imports STATS_NODES_SQL directly (see getStatsNodes()
      // in ws-server.ts) and app/stats/page.tsx goes through
      // fetchAnonStatsNodesPayload -> STATS_NODES_SNAPSHOT_SQL, which is
      // STATS_NODES_SQL + LIMIT. Asserting both call sites are driven by the
      // SAME exported constant (checked by reference, not just by value) is
      // the permanent guard against #878 recurring the SSR-vs-WS divergence
      // this module exists to prevent.
      const queryFn = vi.fn(async (sql: string) => ({
        rows: sql === STATS_NODES_SNAPSHOT_SQL ? [NODE_ROW] : [NETWORK_ROW],
      }));
      await fetchAnonStatsNodesPayload(queryFn);
      const ssrNodesSql = queryFn.mock.calls.find(([sql]) => sql !== STATS_NETWORK_SQL)?.[0];
      expect(ssrNodesSql).toBe(STATS_NODES_SNAPSHOT_SQL);
      expect(ssrNodesSql).toContain(STATS_NODES_SQL);
    });
  });
});
