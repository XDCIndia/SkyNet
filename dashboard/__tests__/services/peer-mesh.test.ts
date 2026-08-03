import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mockQuery } from '@/lib/test-utils';
import { recordPeerObservation, syncPeerMeshFromSnapshots } from '@/services/peer-mesh';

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
