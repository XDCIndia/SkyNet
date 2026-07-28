/**
 * Regression tests for issue #804 — the `peak_metrics` CTE in
 * GET /api/v1/fleet/status used to compute each node's 30-day peak block
 * height with a full parallel seq scan of raw skynet.node_metrics (~395ms
 * over 2.8M+ rows). It now reads skynet.node_metrics_hourly (migration 198)
 * for the bulk of the 30-day window and unions in a narrow, bounded raw
 * lookup for whatever hasn't rolled up yet, so the fix must not
 * silently drop a peak that only exists in that still-unrolled tail.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/fleet/status/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';
import { memDelPrefix } from '@/lib/cache';

const nodeRow = {
  id: 'node-1',
  name: 'Node 1',
  host: 'host1.example.com',
  role: 'validator',
  is_active: true,
  created_at: new Date('2025-01-01').toISOString(),
  email: null,
  telegram: null,
  client_type: 'geth',
  node_type: 'fullnode',
  network: 'mainnet',
  chain_id: 50,
  sync_mode: 'full',
  ipv4: null,
  ipv6: null,
  docker_image: null,
  block_height: '5000100',
  sync_percent: 100,
  peer_count: 10,
  is_syncing: false,
  cpu_percent: 10,
  memory_percent: 10,
  disk_percent: 10,
  chain_data_size: 0,
  database_size: 0,
  storage_type: null,
  iops_estimate: 0,
  client_version: 'geth/v1.0/linux-amd64',
  os_type: 'linux',
  os_release: '',
  os_arch: 'amd64',
  kernel_version: '',
  stall_hours: 0,
  stalled_at_block: 0,
  health_score: 100,
  collected_at: new Date().toISOString(),
  prev_block_height: '5000000',
  // #804 regression: this peak is only observable from the still-unrolled
  // raw tail (a height higher than node_metrics_hourly could know about
  // yet) — the fix must not lose it.
  peak_block_height: '5000200',
  block_diff: 100,
  status: 'healthy',
};

function mockFleetStatusQueries(nodes: object[] = [nodeRow]) {
  mockQuery
    .mockResolvedValueOnce([]) // healthRows
    .mockResolvedValueOnce(nodes) // nodeStatusRows (peak_metrics CTE join)
    .mockResolvedValueOnce([]); // incidentRows
}

describe('GET /api/v1/fleet/status — peak_metrics rollup+raw union (#804)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    memDelPrefix('skynet:fleet:status'); // bust the 5s in-memory cache between tests
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new Error('network disabled in test'))
    );
  });

  it('surfaces a peak from the still-unrolled raw tail in peakBlock', async () => {
    mockFleetStatusQueries();
    const req = createMockRequest('GET', '/api/v1/fleet/status');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    const node = body.data.nodes.find((n: any) => n.id === 'node-1');
    expect(node).toBeDefined();
    expect(node.peakBlock).toBe(5000200);
  });

  it('queries node_metrics_hourly (the rollup) for the peak, not a raw 30-day scan alone', async () => {
    mockFleetStatusQueries();
    const req = createMockRequest('GET', '/api/v1/fleet/status');
    await GET(req);

    const nodeStatusCall = mockQuery.mock.calls[1] as [string, unknown[]];
    const sql = nodeStatusCall[0];
    expect(sql).toContain('node_metrics_hourly');
    expect(sql).toMatch(/UNION ALL/);
  });

  it('bounds the raw side of the union instead of repeating the old unbounded 30-day raw scan (#804 regression guard)', async () => {
    mockFleetStatusQueries();
    const req = createMockRequest('GET', '/api/v1/fleet/status');
    await GET(req);

    const nodeStatusCall = mockQuery.mock.calls[1] as [string, unknown[]];
    const sql = nodeStatusCall[0];
    // The old defect: MAX(block_height) straight off node_metrics filtered
    // only by a 30-day window (no rollup, no narrower raw bound).
    expect(sql).not.toMatch(
      /peak_metrics AS \(\s*SELECT\s+node_id,\s+MAX\(block_height\) as peak_block_height\s+FROM skynet\.node_metrics\s+WHERE collected_at > NOW\(\) - INTERVAL '30 days'/
    );
    // The raw branch of the union must key off the newest rolled-up bucket
    // (or fall back to the 30-day boundary when no rollups exist yet), not
    // an unconditional 30-day raw scan.
    expect(sql).toMatch(/SELECT MAX\(bucket\) FROM skynet\.node_metrics_hourly/);
  });

  it('still returns 0 peakBlock for a node with no metrics rows at all', async () => {
    const offlineNode = { ...nodeRow, peak_block_height: null, block_height: null, prev_block_height: null };
    mockFleetStatusQueries([offlineNode]);
    const req = createMockRequest('GET', '/api/v1/fleet/status');
    const res = await GET(req);
    const body = await res.json();
    const node = body.data.nodes.find((n: any) => n.id === 'node-1');
    expect(node.peakBlock).toBe(0);
  });
});

describe('GET /api/v1/fleet/status — per-chain sync% (#826)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    memDelPrefix('skynet:fleet:status');
    // RPC probes always fail in tests, so sync% falls back to the per-chain
    // fleet max — the exact path that used to silently default to
    // 'mainnet' for any node without a 'mainnet'/'apothem' network string.
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network disabled in test')));
  });

  it('a node on a brand-new/unregistered chain id is admitted and its sync% is computed against its OWN chain, not mainnet', async () => {
    // Chain 34093 has no 'network' string in the DB today (the real live
    // bug) and 999999999 has never been seen by this app at all.
    const novelNode = {
      ...nodeRow,
      id: 'node-novel',
      chain_id: 999999999,
      network: null,
      block_height: '42',
    };
    const featuredNode = {
      ...nodeRow,
      id: 'node-34093',
      chain_id: 34093,
      network: null,
      block_height: '100',
    };
    // A real mainnet node at a much higher block height — if the bug were
    // still present, the two chains above would be measured against THIS
    // height and show a near-zero sync%.
    const mainnetNode = { ...nodeRow, id: 'node-mainnet', chain_id: 50, network: 'mainnet', block_height: '5000100' };

    mockFleetStatusQueries([mainnetNode, featuredNode, novelNode]);
    const req = createMockRequest('GET', '/api/v1/fleet/status');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();

    const novel = body.data.nodes.find((n: any) => n.id === 'node-novel');
    const featured = body.data.nodes.find((n: any) => n.id === 'node-34093');
    expect(novel).toBeDefined();
    expect(featured).toBeDefined();

    // Each chain's fleet-max fallback height is its OWN single node's block
    // height, so a fully-synced solo node reports 100% — never measured
    // against mainnet's much larger height.
    expect(novel.syncPercent).toBe(100);
    expect(featured.syncPercent).toBe(100);
    expect(novel.networkHeight).toBe(42);
    expect(featured.networkHeight).toBe(100);

    // Network name falls back to the chain registry, not a hardcoded 'mainnet' lie.
    expect(featured.network).toBe('chain-34093');
    expect(novel.network).toBe('chain-999999999');

    // chainHeights covers every live chain, not just mainnet/apothem.
    expect(body.data.chainHeights).toMatchObject({
      '50': 5000100,
      '34093': 100,
      '999999999': 42,
    });
  });
});
