/**
 * Channel-schema contract tests for the `nodes` / `blocks` broadcasts in
 * dashboard/ws-server.ts (issue #479, T16).
 *
 * ws-server.ts is a standalone script: it exports nothing, calls main() at
 * module scope and process.exit(1)s when DATABASE_URL is unset, so its
 * helpers cannot be imported directly — and the file is out of scope for
 * edits. Instead this test extracts the pure helper region (the v_stats_*
 * query helpers + buildBlocksMessageData) from the source text, transpiles
 * it with the project's own TypeScript compiler and evaluates it with
 * stubbed dbQuery/jsonLog/safeForLog. The tests therefore exercise the REAL
 * message-building code against a mocked pool; they fail loudly if the
 * source markers move, which is the intended drift guard.
 *
 * Round 12: buildNodesMessageData/chainName/toNumOrNull/toIsoOrNull moved to
 * lib/stats-payload.ts (shared with the /stats SSR snapshot) and are
 * imported by ws-server.ts — so they are imported here the same way and
 * injected into the evaluated region. buildNodesMessageData is additionally
 * tested directly in __tests__/lib/stats-payload.test.ts.
 */

import { describe, it, expect, beforeAll, vi, type Mock } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  buildNodesMessageData,
  chainName,
  toIsoOrNull,
  toNumOrNull,
  withGenesisHeads,
  STATS_NODES_SQL,
  STATS_NETWORK_SQL,
} from '@/lib/stats-payload';

type StatsRow = Record<string, unknown>;

interface WsHelpers {
  getStatsNodes(): Promise<StatsRow[]>;
  getStatsNetwork(): Promise<StatsRow[]>;
  getStatsCharts(): Promise<StatsRow[]>;
  chainName(chainId: number): string;
  buildNodesMessageData(
    nodeRows: StatsRow[],
    networkRows: StatsRow[],
    maskIps?: boolean,
    managedNodeKeys?: Set<string>,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  buildBlocksMessageData(
    chartRows: StatsRow[],
    nodeRows: StatsRow[],
    networkRows: StatsRow[],
    cachedTopMiners?: Record<string, Array<{ miner: string; blocks: number }>>,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): any;
}

let helpers: WsHelpers;
let dbQueryMock: Mock;
let jsonLogMock: Mock;

beforeAll(() => {
  const src = readFileSync(
    fileURLToPath(new URL('../../ws-server.ts', import.meta.url)),
    'utf8'
  );
  // Region: stats-query error guard → end of buildBlocksMessageData.
  // (buildNodesMessageData & the scalar helpers now live in lib/stats-payload
  // and are injected below; the region still defines getStatsNodes/
  // getStatsNetwork/getStatsCharts + buildBlocksMessageData.)
  const start = src.indexOf('const statsQueryErrorLogged');
  const end = src.indexOf('// Backpressure-aware broadcast');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(
      'ws-server.ts helper region markers not found — update the extractor in stats-channels.test.ts'
    );
  }
  const js = ts.transpileModule(src.slice(start, end), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;

  dbQueryMock = vi.fn();
  jsonLogMock = vi.fn();
  const factory = new Function(
    'dbQuery',
    'jsonLog',
    'safeForLog',
    'chainName',
    'toNumOrNull',
    'toIsoOrNull',
    'buildNodesMessageData',
    'withGenesisHeads',
    'STATS_NODES_SQL',
    'STATS_NETWORK_SQL',
    `${js}\nreturn { getStatsNodes, getStatsNetwork, getStatsCharts, chainName, buildNodesMessageData, buildBlocksMessageData };`
  );
  helpers = factory(
    dbQueryMock,
    jsonLogMock,
    (s: unknown) => String(s),
    chainName,
    toNumOrNull,
    toIsoOrNull,
    buildNodesMessageData,
    withGenesisHeads,
    STATS_NODES_SQL,
    STATS_NETWORK_SQL
  ) as WsHelpers;
});

const sortedKeys = (obj: object): string[] => Object.keys(obj).sort();

// =============================================================================
// buildNodesMessageData — `nodes` channel data: { network: [...], nodes: [...] }
// =============================================================================

describe('buildNodesMessageData (nodes channel)', () => {
  const networkRow: StatsRow = {
    chain_id: '50',
    node_count: '3',
    active_count: '2',
    syncing_count: '1',
    best_block: '1200',
    avg_block_time_ms: '2000',
    avg_propagation_ms: '225',
    blocks_fresh: true,
  };
  const fullNodeRow: StatsRow = {
    name: 'node-1',
    chain_id: '50',
    network: 'mainnet',
    node_ip: '203.0.113.1',
    coinbase: '0xabc',
    client_type: 'geth',
    client_version: 'XDC/v1.5.0',
    block_height: '1200',
    block_hash: '0xhash',
    peer_count: '11',
    pending_tx: '4',
    tx_pool_queued: '2',
    last_seen: '2026-10-20T12:00:00Z',
    gas_price: '250',
    rpc_latency_ms: '42',
    is_active: true,
    is_syncing: false,
    mining: true,
    uptime_percent: '99.5',
    propagation_ms: '150',
    last_committed_number: '1199',
    last_committed_round: '7',
    last_committed_hash: '0xcommit',
    location_lat: '1.35',
    location_lng: '103.8',
    location_country: 'SG',
  };

  it('top-level data has exactly { network, nodes }', () => {
    const data = helpers.buildNodesMessageData([fullNodeRow], [networkRow]);
    expect(sortedKeys(data)).toEqual(['network', 'nodes']);
  });

  it('network entries carry the exact camelCase key set', () => {
    const data = helpers.buildNodesMessageData([], [networkRow]);
    // #913 closeout: bestBlockHash/topMiners were removed from this
    // (nodes-channel) network summary — nothing ever consumed them here.
    // The reachable topMiners is the `blocks` channel's own, separately
    // built, copy (see the `buildBlocksMessageData` describe block below).
    expect(sortedKeys(data.network[0])).toEqual([
      'active',
      'avgBlockTime',
      'avgPropagationMs',
      'bestBlock',
      'blocksFresh',
      'chainId',
      'name',
      'nodeCount',
      'syncing',
    ]);
  });

  it('network entry maps snake_case rows to typed camelCase values, with #878 nodeCount/active/syncing derived from the node rows (not networkRow.node_count/active_count/syncing_count)', () => {
    // networkRow's node_count/active_count/syncing_count ('3'/'2'/'1') are
    // the view's own unfiltered aggregates — #878 requires nodeCount/active/
    // syncing to instead reflect whatever rows are actually in `nodes` (the
    // rows STATS_NODES_SQL's staleness filter already let through), or the
    // tiles and the table could disagree. Supply node rows that add up to
    // the same numbers the old passthrough test hardcoded, so bestBlock/
    // avgBlockTime/avgPropagationMs/blocksFresh (which are NOT part of
    // #878's node-count reconciliation) keep asserting straight from
    // networkRow as before.
    const chain50Active = { ...fullNodeRow, name: 'n1', chain_id: '50', is_active: true, is_syncing: false };
    const chain50Syncing = { ...fullNodeRow, name: 'n2', chain_id: '50', is_active: true, is_syncing: true };
    // Distinct coinbase: an offline row sharing a live row's coinbase is
    // folded by lib/stats-dedupe.ts and would (correctly) not be counted.
    const chain50Offline = { ...fullNodeRow, name: 'n3', chain_id: '50', coinbase: '0xdef', is_active: false, is_syncing: false };
    const data = helpers.buildNodesMessageData(
      [chain50Active, chain50Syncing, chain50Offline],
      [networkRow]
    );
    expect(data.network[0]).toEqual({
      chainId: 50,
      name: 'XDC Mainnet',
      nodeCount: 3,
      active: 2,
      syncing: 1,
      bestBlock: 1200,
      avgBlockTime: 2000,
      avgPropagationMs: 225,
      blocksFresh: true,
    });
  });

  it('#878: a chain with zero surviving node rows still gets a network summary entry, but with nodeCount/active/syncing all 0 (never the stale view totals)', () => {
    const data = helpers.buildNodesMessageData([], [networkRow]);
    expect(data.network[0]).toMatchObject({ nodeCount: 0, active: 0, syncing: 0 });
  });

  it('node entries carry the exact frozen camelCase key set', () => {
    const data = helpers.buildNodesMessageData([fullNodeRow], []);
    expect(sortedKeys(data.nodes[0])).toEqual([
      'active',
      'blockHash',
      'blockNumber',
      'chainId',
      'clientType',
      'clientVersion',
      'coinbase',
      'country',
      'datadirBytes',
      'datadirMeasuredAt',
      'dbChaindataSize',
      'gasPrice',
      'gcMode',
      'hasApiKey',
      'headBlock',
      'ip',
      'lastCommitted',
      'lastHeartbeat',
      'lastSeen',
      'lat',
      'latencyMs',
      'lng',
      'mining',
      'name',
      'network',
      'peers',
      'pending',
      'propagationMs',
      'queued',
      'stateScheme',
      'syncMode',
      'syncPercent',
      'syncTargetBlock',
      'syncing',
      'uptimePercent',
    ]);
  });

  it('node entry maps a full v_stats_nodes row to the documented values', () => {
    const data = helpers.buildNodesMessageData([fullNodeRow], []);
    expect(data.nodes[0]).toEqual({
      name: 'node-1',
      chainId: 50,
      network: 'mainnet',
      ip: '203.0.113.1',
      coinbase: '0xabc',
      clientType: 'geth',
      clientVersion: 'XDC/v1.5.0',
      blockNumber: 1200,
      blockHash: '0xhash',
      peers: 11,
      pending: 4,
      // #1207: txpool queued + last report time
      queued: 2,
      lastSeen: '2026-10-20T12:00:00.000Z',
      gasPrice: 250,
      latencyMs: 42,
      active: true,
      syncing: false,
      mining: true,
      uptimePercent: 99.5,
      propagationMs: 150,
      lastCommitted: { number: 1199, round: 7, hash: '0xcommit' },
      lat: 1.35,
      lng: 103.8,
      country: 'SG',
      // No managedNodeKeys arg was passed — refs #852/#837/#814, defaults to
      // "not known to be managed" rather than guessing.
      hasApiKey: false,
      syncMode: null,
      gcMode: null,
      stateScheme: null,
      datadirBytes: null,
      datadirMeasuredAt: null,
      dbChaindataSize: null,
      lastHeartbeat: null,
      syncPercent: null,
      syncTargetBlock: null,
      headBlock: { proposer: '0xabc', txCount: null, blobCount: null, gasUsed: null, gasLimit: null, sizeBytes: null, builder: null, blockTime: null, fromBlock: null },
    });
  });

  it('missing columns become null/false and lastCommitted is null without a number', () => {
    const data = helpers.buildNodesMessageData([{ name: 'bare' }], []);
    expect(data.nodes[0]).toEqual({
      name: 'bare',
      chainId: null,
      network: null,
      ip: null,
      coinbase: null,
      clientType: null,
      clientVersion: null,
      blockNumber: null,
      blockHash: null,
      peers: null,
      pending: null,
      queued: null,
      lastSeen: null,
      gasPrice: null,
      latencyMs: null,
      active: false,
      syncing: false,
      // #912: an absent `mining` column must stay unmeasured (null), never
      // silently coerced to false — that coercion is the exact defect #912
      // documents (25 of 68 fresh nodes labelled "Follower" from NULL).
      mining: null,
      uptimePercent: null,
      propagationMs: null,
      lastCommitted: null,
      lat: null,
      lng: null,
      country: null,
      hasApiKey: false,
      syncMode: null,
      gcMode: null,
      stateScheme: null,
      datadirBytes: null,
      datadirMeasuredAt: null,
      dbChaindataSize: null,
      lastHeartbeat: null,
      syncPercent: null,
      syncTargetBlock: null,
      headBlock: { proposer: null, txCount: null, blobCount: null, gasUsed: null, gasLimit: null, sizeBytes: null, builder: null, blockTime: null, fromBlock: null },
    });
  });

  it('marks a node present in managedNodeKeys as hasApiKey=true, keyed on the raw (unmasked) name', () => {
    const managedKeys = new Set([`${fullNodeRow.name}|${fullNodeRow.chain_id}`]);
    const data = helpers.buildNodesMessageData([fullNodeRow], [], false, managedKeys);
    expect(data.nodes[0].hasApiKey).toBe(true);
  });

  it('chainName covers known chains and falls back for unknown ones', () => {
    expect(helpers.chainName(50)).toBe('XDC Mainnet');
    expect(helpers.chainName(51)).toBe('XDC Apothem');
    expect(helpers.chainName(5151)).toBe('XDC Devnet');
    expect(helpers.chainName(999)).toBe('Network 999');
  });
});

// =============================================================================
// buildBlocksMessageData — `blocks` channel data:
// { charts, topMiners, propagationHistogram, best, recent } keyed by chainId-string
// =============================================================================

describe('buildBlocksMessageData (blocks channel)', () => {
  const chartRows: StatsRow[] = [
    {
      chain_id: 50, number: 100, hash: '0xh100', miner: '0xmA',
      block_time_ms: '2000', difficulty: '99999999999999999999',
      tx_count: '3', gas_used: '84000', block_ts: '2026-06-01T00:00:00.000Z',
    },
    {
      chain_id: 50, number: 101, hash: '0xh101', miner: '0xmB',
      block_time_ms: null, difficulty: null,
      tx_count: '0', gas_used: '21000', block_ts: '2026-06-01T00:00:02.000Z',
    },
    {
      chain_id: 51, number: 7, hash: '0xh7', miner: '0xmA',
      block_time_ms: '5000', difficulty: '5',
      tx_count: '1', gas_used: '100', block_ts: '2026-06-01T00:00:10.000Z',
    },
  ];
  const nodeRows: StatsRow[] = [
    { chain_id: 50, propagation_ms: '99' },    // → bucket 100
    { chain_id: 50, propagation_ms: '250' },   // → bucket 500 (edge is exclusive)
    { chain_id: 50, propagation_ms: 2600 },    // → overflow bucket 10000
    { chain_id: 50, propagation_ms: null },    // skipped
    { chain_id: null, propagation_ms: 10 },    // skipped (no chain)
  ];
  const networkRows: StatsRow[] = [
    {
      chain_id: 50,
      top_miners: [
        { miner: '0xmA', blocks: 24 },
        { miner: '0xmB', blocks: 23 },
      ],
    },
    { chain_id: 77, best_block: '42', best_block_hash: '0xh42' },
  ];

  it('top-level data has exactly { charts, topMiners, propagationHistogram, best, recent }', () => {
    const data = helpers.buildBlocksMessageData(chartRows, nodeRows, networkRows);
    expect(sortedKeys(data)).toEqual(['best', 'charts', 'propagationHistogram', 'recent', 'topMiners']);
  });

  it('charts are keyed by chainId-string with the exact series keys', () => {
    const data = helpers.buildBlocksMessageData(chartRows, [], []);
    expect(sortedKeys(data.charts)).toEqual(['50', '51']);
    expect(sortedKeys(data.charts['50'])).toEqual([
      'blockTime',
      'difficulty',
      'gasUsed',
      'labels',
      'txCount',
    ]);
    expect(data.charts['50']).toEqual({
      blockTime: [2000, null],
      difficulty: ['99999999999999999999', null], // precision-safe string kept as-is
      txCount: [3, 0],
      gasUsed: [84000, 21000],
      labels: [100, 101],
    });
    expect(data.charts['51'].labels).toEqual([7]);
  });

  it('topMiners prefers the v_stats_network jsonb, falls back to counting chart rows', () => {
    const data = helpers.buildBlocksMessageData(chartRows, [], networkRows);
    // chain 50: pre-aggregated jsonb wins
    expect(data.topMiners['50']).toEqual([
      { miner: '0xmA', blocks: 24 },
      { miner: '0xmB', blocks: 23 },
    ]);
    // chain 51: no network row → counted from chart rows
    expect(data.topMiners['51']).toEqual([{ miner: '0xmA', blocks: 1 }]);
    // miner entries expose exactly { miner, blocks }
    expect(sortedKeys(data.topMiners['50'][0])).toEqual(['blocks', 'miner']);
  });

  it('propagationHistogram buckets node propagation_ms per chain', () => {
    const data = helpers.buildBlocksMessageData([], nodeRows, []);
    expect(data.propagationHistogram['50']).toEqual([
      { bucketMs: 100, count: 1 },
      { bucketMs: 250, count: 0 },
      { bucketMs: 500, count: 1 },
      { bucketMs: 1000, count: 0 },
      { bucketMs: 2500, count: 0 },
      { bucketMs: 10000, count: 1 },
    ]);
    expect(sortedKeys(data.propagationHistogram['50'][0])).toEqual(['bucketMs', 'count']);
    // null chain_id rows never create a histogram key
    expect(data.propagationHistogram['null']).toBeUndefined();
  });

  it('best comes from the newest chart row and falls back to v_stats_network.best_block', () => {
    const data = helpers.buildBlocksMessageData(chartRows, [], networkRows);
    expect(sortedKeys(data.best['50'])).toEqual(['hash', 'number', 'ts']);
    expect(data.best['50']).toEqual({
      number: 101,
      hash: '0xh101',
      ts: '2026-06-01T00:00:02.000Z',
    });
    expect(data.best['51']).toEqual({
      number: 7,
      hash: '0xh7',
      ts: '2026-06-01T00:00:10.000Z',
    });
    // chain 77 has no chart rows → best_block fallback with ts: null
    expect(data.best['77']).toEqual({ number: 42, hash: '0xh42', ts: null });
  });

  it('empty inputs produce empty keyed objects (broadcast never crashes)', () => {
    const data = helpers.buildBlocksMessageData([], [], []);
    expect(data).toEqual({ charts: {}, topMiners: {}, propagationHistogram: {}, best: {}, recent: {} });
  });

  it('recent is newest-first with exact entry keys and coerced values (RT-UI-1)', () => {
    const rows: StatsRow[] = [
      {
        chain_id: 50, number: 100, hash: '0xh100', miner: '0xmA',
        tx_count: '3', gas_used: '84000',
        block_ts: '2026-06-01T00:00:00.000Z', first_seen_at: '2026-06-01T00:00:01.000Z',
      },
      {
        chain_id: 50, number: 101, hash: null, miner: null,
        tx_count: null, gas_used: null, block_ts: null, first_seen_at: null,
      },
    ];
    const data = helpers.buildBlocksMessageData(rows, [], []);
    expect(data.recent['50']).toHaveLength(2);
    // newest (highest number) first
    expect(data.recent['50'].map((b: StatsRow) => b.number)).toEqual([101, 100]);
    expect(sortedKeys(data.recent['50'][0])).toEqual([
      'blockTs', 'firstSeenAt', 'gasUsed', 'hash', 'miner', 'number', 'txCount',
    ]);
    expect(data.recent['50'][1]).toEqual({
      number: 100,
      hash: '0xh100',
      miner: '0xmA',
      txCount: 3,
      gasUsed: 84000,
      blockTs: '2026-06-01T00:00:00.000Z',
      firstSeenAt: '2026-06-01T00:00:01.000Z',
    });
    // nulls pass through as null (never undefined/NaN)
    expect(data.recent['50'][0]).toEqual({
      number: 101, hash: null, miner: null, txCount: null, gasUsed: null,
      blockTs: null, firstSeenAt: null,
    });
  });

  it('recent is capped at the last 15 blocks per chain', () => {
    const rows: StatsRow[] = Array.from({ length: 40 }, (_, i) => ({
      chain_id: 50, number: i + 1, hash: `0xh${i + 1}`, miner: '0xmA',
      tx_count: '0', gas_used: '0', block_ts: '2026-06-01T00:00:00.000Z',
    }));
    const data = helpers.buildBlocksMessageData(rows, [], []);
    expect(data.recent['50']).toHaveLength(15);
    expect(data.recent['50'][0].number).toBe(40);
    expect(data.recent['50'][14].number).toBe(26);
  });

  it('RT-SERVER-2(b): a provided cached topMiners is reused verbatim, skipping the recompute', () => {
    const cached = { '99': [{ miner: '0xCached', blocks: 5 }] };
    const data = helpers.buildBlocksMessageData(chartRows, [], networkRows, cached);
    // Not the value the inputs would have produced — the cache wins outright.
    expect(data.topMiners).toEqual(cached);
    // The other maps are still built from the live rows.
    expect(sortedKeys(data.charts)).toEqual(['50', '51']);
  });
});

// =============================================================================
// v_stats_* query helpers against a mocked pool (dbQuery stub)
// =============================================================================

describe('v_stats_* query helpers (mocked pool)', () => {
  it('getStatsNodes queries skynet.v_stats_nodes and returns rows', async () => {
    dbQueryMock.mockResolvedValueOnce({ rows: [{ name: 'n1' }] });
    const rows = await helpers.getStatsNodes();
    expect(rows).toEqual([{ name: 'n1' }]);
    const lastCall = dbQueryMock.mock.calls[dbQueryMock.mock.calls.length - 1];
    expect(String(lastCall[0])).toContain('FROM skynet.v_stats_nodes');
  });

  it('#878: getStatsNodes (WS) runs the literal STATS_NODES_SQL constant exported by lib/stats-payload, including the staleness filter — proving the WS broadcast cannot diverge from the SSR snapshot, which is built from the same constant', async () => {
    dbQueryMock.mockResolvedValueOnce({ rows: [] });
    await helpers.getStatsNodes();
    const lastCall = dbQueryMock.mock.calls[dbQueryMock.mock.calls.length - 1];
    expect(lastCall[0]).toBe(STATS_NODES_SQL);
    expect(String(lastCall[0])).toMatch(/last_seen\s+IS\s+NOT\s+NULL/i);
  });

  it('getStatsCharts queries skynet.v_stats_charts ordered oldest → newest', async () => {
    dbQueryMock.mockResolvedValueOnce({ rows: [] });
    await helpers.getStatsCharts();
    const lastCall = dbQueryMock.mock.calls[dbQueryMock.mock.calls.length - 1];
    const sql = String(lastCall[0]);
    expect(sql).toContain('skynet.v_stats_charts');
    expect(sql).toContain('ORDER BY chain_id, number ASC');
  });

  it('a failing view query returns [] and logs the warning only once per view', async () => {
    dbQueryMock.mockRejectedValue(new Error('relation "skynet.v_stats_network" does not exist'));

    const first = await helpers.getStatsNetwork();
    const second = await helpers.getStatsNetwork();

    expect(first).toEqual([]);
    expect(second).toEqual([]);
    const warns = jsonLogMock.mock.calls.filter(
      (c) => c[0] === 'warn' && c[1] === 'ws_stats_view_query_failed'
    );
    expect(warns).toHaveLength(1);
    expect(warns[0][2]).toMatchObject({ view: 'skynet.v_stats_network' });
  });
});
