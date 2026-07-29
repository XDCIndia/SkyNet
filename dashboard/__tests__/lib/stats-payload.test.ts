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

  it('maps the network summary including the #523 blocksFresh guard', () => {
    const out = buildNodesMessageData([NODE_ROW], [NETWORK_ROW], true);
    expect(out.network[0]).toEqual({
      chainId: 51,
      name: 'XDC Apothem',
      nodeCount: 5,
      active: 4,
      syncing: 1,
      bestBlock: 57228296,
      avgBlockTime: 2000,
      avgPropagationMs: 130,
      blocksFresh: true,
    });
    const stale = buildNodesMessageData([], [{ ...NETWORK_ROW, blocks_fresh: false }], true);
    expect(stale.network[0]!.blocksFresh).toBe(false);
  });

  it('tolerates NULL metric columns (unsynced/offline nodes)', () => {
    const nullRow = { ...NODE_ROW, block_height: null, propagation_ms: null, peer_count: null, last_committed_number: null };
    const out = buildNodesMessageData([nullRow], [], true);
    expect(out.nodes[0]!.blockNumber).toBeNull();
    expect(out.nodes[0]!.propagationMs).toBeNull();
    expect(out.nodes[0]!.lastCommitted).toBeNull();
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
