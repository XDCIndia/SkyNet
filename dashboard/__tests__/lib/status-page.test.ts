/**
 * Tests for issue #641 — public network status page.
 *
 * Covers the component registry, the pure rollup/mapping helpers, the
 * chain-consensus probe (global fetch stubbed for JSON-RPC), the full
 * payload builder (DB via the global @/lib/db mock), and the in-process
 * payload cache.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mockQuery } from '@/lib/test-utils';
import { memDel } from '@/lib/cache';
import {
  STATUS_COMPONENTS,
  STATUS_PAGE_NETWORKS,
  STATUS_PAGE_CACHE_KEY,
  publicStatusFromComponent,
  rollupPublicStatus,
  computeOverallStatus,
  probeChainConsensus,
  buildNetworkStatus,
  buildStatusPagePayload,
  buildStatusPagePayloadUncached,
} from '@/lib/status-page';

// ---------------------------------------------------------------------------
// JSON-RPC stub helpers
// ---------------------------------------------------------------------------

function rpcResponse(result: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => ({ jsonrpc: '2.0', id: 1, result }),
  } as Response;
}

/** Healthy chain: block 100 (not an epoch boundary), 108 masternodes. */
function healthyRpcFetch() {
  return vi.fn(async (_url: unknown, init?: { body?: string }) => {
    const { method } = JSON.parse(init?.body ?? '{}');
    switch (method) {
      case 'eth_blockNumber':
        return rpcResponse('0x64'); // 100 — not a multiple of the 900-block epoch
      case 'XDPoS_getMasternodesByNumber':
        return rpcResponse({
          Number: '0x64',
          Masternodes: Array.from({ length: 108 }, (_, i) => `0xmn${i}`),
          Standbynodes: [],
          Penalty: [],
        });
      case 'XDPoS_getQC':
        return rpcResponse(null);
      case 'XDPoS_getVotesByNumber':
        return rpcResponse(
          Array.from({ length: 108 }, (_, i) => ({
            masternode: `0xmn${i}`,
            timestamp: 1_700_000_000_000,
            signature: '0xsig',
          })),
        );
      default:
        return rpcResponse(null);
    }
  });
}

// ---------------------------------------------------------------------------
// DB stub: everything healthy
// ---------------------------------------------------------------------------

function mockHealthyDb() {
  const now = new Date().toISOString();
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM skynet.nodes')) {
      return { rows: [{ node_count: '3' }] };
    }
    if (sql.includes('FROM skynet.node_metrics')) {
      return { rows: [{ last_block: '12345', last_ingest: now }] };
    }
    if (sql.includes('FROM skynet.self_metrics')) {
      return {
        rows: [
          { metric: 'collector.last_cycle', value: 120, detail: {}, updated_at: now },
          { metric: 'ws.queue_depth_bytes', value: 0, detail: {}, updated_at: now },
        ],
      };
    }
    if (sql.includes('FROM skynet.rpc_probe_results')) {
      return { rows: [{ total: '100', ok: '99' }] };
    }
    return { rows: [] };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  memDel(STATUS_PAGE_CACHE_KEY);
  vi.stubGlobal('fetch', healthyRpcFetch());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// Component registry
// ---------------------------------------------------------------------------

describe('status component registry (#641)', () => {
  it('has unique ids and covers both chain and platform scopes', () => {
    const ids = STATUS_COMPONENTS.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(STATUS_COMPONENTS.some((c) => c.scope === 'chain')).toBe(true);
    expect(STATUS_COMPONENTS.some((c) => c.scope === 'platform')).toBe(true);
    for (const c of STATUS_COMPONENTS) {
      expect(c.name.length).toBeGreaterThan(0);
      expect(c.description.length).toBeGreaterThan(0);
    }
  });

  it('surfaces mainnet and testnet (apothem) networks', () => {
    expect(STATUS_PAGE_NETWORKS).toContain('mainnet');
    expect(STATUS_PAGE_NETWORKS).toContain('apothem');
  });
});

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe('status rollup helpers (#641)', () => {
  it('maps internal component status to the public vocabulary', () => {
    expect(publicStatusFromComponent('up')).toBe('operational');
    expect(publicStatusFromComponent('degraded')).toBe('degraded_performance');
    expect(publicStatusFromComponent('down')).toBe('major_outage');
    expect(publicStatusFromComponent('unknown')).toBe('unknown');
  });

  it('rollupPublicStatus is worst-of, ignoring unknown', () => {
    expect(rollupPublicStatus([])).toBe('unknown');
    expect(rollupPublicStatus(['unknown', 'unknown'])).toBe('unknown');
    expect(rollupPublicStatus(['operational', 'unknown'])).toBe('operational');
    expect(rollupPublicStatus(['operational', 'degraded_performance'])).toBe('degraded_performance');
    expect(rollupPublicStatus(['operational', 'major_outage'])).toBe('major_outage');
    expect(rollupPublicStatus(['degraded_performance', 'partial_outage'])).toBe('partial_outage');
  });

  it('computeOverallStatus maps components to the banner status', () => {
    expect(computeOverallStatus(['operational', 'operational'])).toBe('operational');
    expect(computeOverallStatus(['operational', 'degraded_performance'])).toBe('degraded_performance');
    expect(computeOverallStatus(['operational', 'major_outage'])).toBe('partial_outage');
    expect(computeOverallStatus(['major_outage', 'major_outage'])).toBe('major_outage');
    // All-unknown must never render as a green banner.
    expect(computeOverallStatus(['unknown', 'unknown'])).toBe('degraded_performance');
  });
});

// ---------------------------------------------------------------------------
// Chain consensus probe
// ---------------------------------------------------------------------------

describe('probeChainConsensus (#641)', () => {
  it('reports operational for a healthy chain', async () => {
    const result = await probeChainConsensus('mainnet');
    expect(result.status).toBe('operational');
    expect(result.detail).toContain('health score 100');
  });

  it('reports major_outage when the masternode set is far below quorum', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: { body?: string }) => {
        const { method } = JSON.parse(init?.body ?? '{}');
        if (method === 'eth_blockNumber') return rpcResponse('0x64');
        if (method === 'XDPoS_getMasternodesByNumber') {
          return rpcResponse({
            Number: '0x64',
            Masternodes: ['0xonly-one'],
            Standbynodes: [],
            Penalty: [],
          });
        }
        return rpcResponse(null);
      }),
    );
    const result = await probeChainConsensus('mainnet');
    expect(result.status).toBe('major_outage');
  });

  it('reports unknown (never throws) when the chain RPC is unreachable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('ECONNREFUSED'))));
    const result = await probeChainConsensus('mainnet');
    expect(result.status).toBe('unknown');
    expect(result.detail).toBe('consensus telemetry unavailable');
  });
});

// ---------------------------------------------------------------------------
// Payload builder
// ---------------------------------------------------------------------------

describe('buildStatusPagePayload (#641)', () => {
  it('builds a fully-operational payload from healthy telemetry', async () => {
    mockHealthyDb();
    const payload = await buildStatusPagePayloadUncached();

    expect(payload.overall).toBe('operational');
    expect(payload.networks).toHaveLength(2);
    expect(payload.networks.map((n) => n.network)).toEqual(['mainnet', 'apothem']);

    const mainnet = payload.networks[0];
    expect(mainnet?.chainId).toBe(50);
    expect(mainnet?.status).toBe('operational');
    expect(mainnet?.components.map((c) => c.id)).toEqual(['consensus']);

    expect(payload.platform.status).toBe('operational');
    expect(payload.platform.components.map((c) => c.id)).toEqual([
      'database',
      'ingestor',
      'collector',
      'websocket',
      'rpc-endpoints',
    ]);
    expect(payload.platform.components.every((c) => c.status === 'operational')).toBe(true);
  });

  it('degrades to unknown components (not a 500) when the DB is down', async () => {
    mockQuery.mockRejectedValue(new Error('connection refused'));
    const payload = await buildStatusPagePayloadUncached();

    // Chain consensus still works (RPC, not DB); platform components go unknown.
    expect(payload.networks.every((n) => n.status === 'operational')).toBe(true);
    for (const c of payload.platform.components) {
      expect(['unknown', 'major_outage']).toContain(c.status);
    }
  });

  it('buildNetworkStatus returns null for an unknown network', async () => {
    expect(await buildNetworkStatus('not-a-network')).toBeNull();
  });

  it('caches the payload in-process (chain RPCs are not re-probed)', async () => {
    mockHealthyDb();
    const first = await buildStatusPagePayload();
    const fetchCallsAfterFirst = (global.fetch as ReturnType<typeof vi.fn>).mock.calls.length;
    const second = await buildStatusPagePayload();
    expect(second).toBe(first);
    expect((global.fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(fetchCallsAfterFirst);
  });
});
