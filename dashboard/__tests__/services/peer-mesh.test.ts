import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mockQuery } from '@/lib/test-utils';
import { recordPeerObservation, syncPeerMeshFromSnapshots, getMeshTopology } from '@/services/peer-mesh';

describe('peer-mesh: recordPeerObservation', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValue({ rows: [] });
  });

  it('upserts into skynet.peers keyed on (node_id, peer_id)', async () => {
    await recordPeerObservation('node-a', 'node-b', 'node-b-name', 42, true);

    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('INSERT INTO skynet.peers');
    expect(sql).toContain('ON CONFLICT (node_id, peer_id)');
    expect(params).toEqual(['node-a', 'node-b', 'node-b-name', 42, true]);
  });

  it('swallows a "does not exist" error (table not migrated yet) without throwing', async () => {
    mockQuery.mockRejectedValueOnce(new Error('relation "skynet.peers" does not exist'));
    await expect(
      recordPeerObservation('node-a', 'node-b', 'node-b-name', null, false)
    ).resolves.toBeUndefined();
  });
});

describe('peer-mesh: syncPeerMeshFromSnapshots', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('matches peer_snapshots.remote_ip against a fleet node\'s node_ip OR ipv4', async () => {
    // #837/#814: peer_snapshots rows only ever come from the Go agent's
    // admin_peers probe (via the heartbeat route), and agent-ingested nodes
    // only populate `ipv4` — `node_ip` is exclusively an ethstats-ingest
    // field. The join must fall back to ipv4 or it silently matches zero
    // rows for exactly the nodes this feature exists to connect.
    // syncPeerMeshFromSnapshots reads via queryAll, which (per lib/db) resolves
    // the row array directly rather than a `{ rows }` QueryResult — unlike
    // `query`/`queryOne`, which mockQuery also stands in for elsewhere in this
    // suite.
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('FROM skynet.peer_snapshots')) {
        expect(sql).toContain("COALESCE(NULLIF(n2.node_ip, ''), host(n2.ipv4))");
        return Promise.resolve([
          { from_node_id: 'node-a', to_node_id: 'node-b', to_node_name: 'node-b-name', latency_ms: 15 },
        ]);
      }
      return Promise.resolve({ rows: [] });
    });

    const result = await syncPeerMeshFromSnapshots();

    expect(result.edgesRecorded).toBe(1);
    const upsertCall = mockQuery.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.peers')
    );
    expect(upsertCall).toBeDefined();
    expect(upsertCall![1]).toEqual(['node-a', 'node-b', 'node-b-name', 15, false]);
  });

  it('returns zero edges and does not throw when the underlying query fails', async () => {
    mockQuery.mockRejectedValue(new Error('relation "skynet.peer_snapshots" does not exist'));
    const result = await syncPeerMeshFromSnapshots();
    expect(result.edgesRecorded).toBe(0);
  });

  it('records nothing when no fleet-to-fleet IP matches are found', async () => {
    mockQuery.mockResolvedValue([]);
    const result = await syncPeerMeshFromSnapshots();
    expect(result.edgesRecorded).toBe(0);
    expect(mockQuery).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO skynet.peers'),
      expect.anything()
    );
  });
});

// #814: getMeshTopology's dataState distinguishes "adjacency cannot be
// measured yet" (fewer than 2 fleet nodes report peer_snapshots — at
// ~0.6% agent coverage in production, this is the common case) from a
// genuine zero-edge measurement, and from a graph with real edges. Before
// this fix MeshTopology had no dataState field at all, so every one of
// these scenarios rendered identically as `edges: []` — indistinguishable
// from "the fleet has no peer connections". Revert the getMeshDataState()
// addition in services/peer-mesh.ts and these fail: getMeshTopology()
// throws (dataState is undefined but the test asserts on its `status`) or,
// once the destructure is guarded, `dataState` is simply absent from the
// object under test.
describe('peer-mesh: getMeshTopology dataState', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  function mockRoute(reportingNodeCount: number, peerRows: any[] = []): void {
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('FROM skynet.nodes')) {
        return Promise.resolve({
          rows: [
            { node_id: 'node-a', node_name: 'a', client_type: 'geth', is_active: true, peer_count: 4 },
            { node_id: 'node-b', node_name: 'b', client_type: 'geth', is_active: true, peer_count: 2 },
          ],
        });
      }
      if (sql.includes('FROM skynet.peers')) {
        return Promise.resolve({ rows: peerRows });
      }
      if (sql.includes('FROM skynet.peer_snapshots')) {
        return Promise.resolve({ rows: [{ n: String(reportingNodeCount) }] });
      }
      return Promise.resolve({ rows: [] });
    });
  }

  it('reports unmeasured with an agent-coverage reason when fewer than 2 nodes report peer_snapshots', async () => {
    mockRoute(1);
    const topology = await getMeshTopology();
    expect(topology.edges).toEqual([]);
    expect(topology.dataState.status).toBe('unmeasured');
    if (topology.dataState.status === 'unmeasured') {
      expect(topology.dataState.reason).toMatch(/agent-monitored/);
      expect(topology.dataState.reason).toMatch(/814/);
    }
  });

  it('reports unmeasured when zero nodes report peer_snapshots', async () => {
    mockRoute(0);
    const topology = await getMeshTopology();
    expect(topology.dataState.status).toBe('unmeasured');
  });

  it('reports empty (a genuine zero-edge measurement) when 2+ nodes report but no edges matched', async () => {
    mockRoute(2, []);
    const topology = await getMeshTopology();
    expect(topology.edges).toEqual([]);
    expect(topology.dataState.status).toBe('empty');
  });

  it('reports ready when at least one real edge exists, without needing the coverage query', async () => {
    mockRoute(2, [
      {
        from_node_id: 'node-a',
        from_node_name: 'a',
        peer_id: 'node-b',
        to_node_name: 'b',
        latency_ms: 10,
        is_trusted: true,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
    ]);
    const topology = await getMeshTopology();
    expect(topology.edges.length).toBe(1);
    expect(topology.dataState.status).toBe('ready');
    expect(mockQuery).not.toHaveBeenCalledWith(
      expect.stringContaining('FROM skynet.peer_snapshots'),
    );
  });

  it('treats an unreadable peer_snapshots table as zero coverage rather than throwing', async () => {
    mockQuery.mockImplementation((sql: string) => {
      if (sql.includes('FROM skynet.nodes')) {
        return Promise.resolve({ rows: [] });
      }
      if (sql.includes('FROM skynet.peers')) {
        return Promise.resolve({ rows: [] });
      }
      if (sql.includes('FROM skynet.peer_snapshots')) {
        return Promise.reject(new Error('relation "skynet.peer_snapshots" does not exist'));
      }
      return Promise.resolve({ rows: [] });
    });
    const topology = await getMeshTopology();
    expect(topology.dataState.status).toBe('unmeasured');
  });
});
