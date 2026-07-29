/**
 * POST /api/v1/nodes/[id]/heartbeat — transactional core write sequence (#806).
 *
 * This route had no dedicated test file before #806. It covers the same
 * class of bug as the sibling /api/v1/nodes/heartbeat route (six-plus
 * statements across nodes/node_metrics/db_size_history with no enclosing
 * transaction): node resolution/auto-create, the node_metrics insert, the
 * node's last_seen/last_heartbeat update, and the DB-size-history snapshot
 * now run inside one withTransaction() call.
 *
 * Statements reached via queryWithResilience() (enode update, stalled/
 * last_restart update, peer-detail collection) are NOT mocked through
 * @/lib/db — that module bypasses the @/lib/db barrel entirely and its
 * internal getPool()/pool.connect() resolve through the mocked `pg` module
 * (see lib/test-utils.ts), landing on `mockPgClient`. Statements via query()
 * from @/lib/db (createIncident, fork-divergence check) land on `mockQuery`.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v1/nodes/[id]/heartbeat/route';
import { createAuthenticatedRequest, mockQuery, mockWithTransaction, mockPgClient } from '@/lib/test-utils';

const NODE_ID = '550e8400-e29b-41d4-a716-446655440000';

function paramsFor(id: string) {
  return { params: Promise.resolve({ id }) };
}

let txClient: any;

describe('POST /api/v1/nodes/[id]/heartbeat', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockResolvedValue({ rows: [] });
    mockPgClient.query.mockResolvedValue({ rows: [] });

    // Default: the node already exists, so the core transaction never has to
    // take the auto-create branch unless a test overrides this.
    txClient = {
      query: vi.fn().mockImplementation(async (sql: string) => {
        if (typeof sql === 'string' && sql.includes('SELECT id FROM skynet.nodes')) {
          return { rows: [{ id: NODE_ID }] };
        }
        return { rows: [] };
      }),
    };
    mockWithTransaction.mockImplementation(async (fn: any) => fn(txClient));
  });

  it('records a heartbeat for an existing node in exactly one transaction', async () => {
    const req = createAuthenticatedRequest('POST', `/api/v1/nodes/${NODE_ID}/heartbeat`, {
      body: {
        blockHeight: 1000,
        peerCount: 5,
        isSyncing: false,
        clientType: 'geth',
        network: 'mainnet',
      },
    });

    const res = await POST(req, paramsFor(NODE_ID));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.nodeId).toBe(NODE_ID);

    // #806: the whole node-resolve + metrics-insert + nodes-update sequence
    // runs inside exactly one transaction — never a bare pool.connect().
    expect(mockWithTransaction).toHaveBeenCalledTimes(1);

    const calls = txClient.query.mock.calls;
    expect(calls.some(([sql]: [string]) => sql.includes('SELECT id FROM skynet.nodes'))).toBe(true);
    expect(calls.some(([sql]: [string]) => sql.includes('INSERT INTO skynet.node_metrics'))).toBe(true);
    expect(calls.some(([sql]: [string]) => sql.includes('UPDATE skynet.nodes') && sql.includes('last_heartbeat'))).toBe(true);
  });

  it('auto-creates the node inside the same transaction when it does not exist yet', async () => {
    const NAME = 'brand-new-node';
    const NEW_ID = '660e8400-e29b-41d4-a716-446655440099';

    txClient.query.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('SELECT id FROM skynet.nodes WHERE name')) {
        return { rows: [] }; // not found
      }
      if (typeof sql === 'string' && sql.includes('INSERT INTO skynet.nodes')) {
        return { rows: [{ id: NEW_ID }] };
      }
      return { rows: [] };
    });

    const req = createAuthenticatedRequest('POST', `/api/v1/nodes/${NAME}/heartbeat`, {
      body: {
        blockHeight: 1,
        clientType: 'geth',
        network: 'mainnet',
      },
    });

    const res = await POST(req, paramsFor(NAME));
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(mockWithTransaction).toHaveBeenCalledTimes(1);

    const metricsInsert = txClient.query.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.node_metrics')
    );
    expect(metricsInsert, 'metrics should be attributed to the newly auto-created id').toBeDefined();
    expect(metricsInsert![1][0]).toBe(NEW_ID);
  });

  it('persists a DB-size-history snapshot in the same transaction when database metrics are present', async () => {
    const req = createAuthenticatedRequest('POST', `/api/v1/nodes/${NODE_ID}/heartbeat`, {
      body: {
        blockHeight: 1000,
        clientType: 'geth',
        network: 'mainnet',
        database: { engine: 'pebble', totalSize: 500, chaindata: 400, ancient: 100 },
      },
    });

    const res = await POST(req, paramsFor(NODE_ID));
    expect(res.status).toBe(200);

    const historyInsert = txClient.query.mock.calls.find(([sql]: [string]) =>
      sql.includes('INSERT INTO skynet.db_size_history')
    );
    expect(historyInsert).toBeDefined();
    expect(historyInsert![1]).toEqual([NODE_ID, 500, 400, 100]);
  });

  it('rolls back and returns 500 without acking success when the metrics insert fails mid-sequence', async () => {
    txClient.query.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('SELECT id FROM skynet.nodes')) {
        return { rows: [{ id: NODE_ID }] };
      }
      if (typeof sql === 'string' && sql.includes('INSERT INTO skynet.node_metrics')) {
        throw new Error('connection terminated unexpectedly');
      }
      return { rows: [] };
    });

    const req = createAuthenticatedRequest('POST', `/api/v1/nodes/${NODE_ID}/heartbeat`, {
      body: {
        blockHeight: 1000,
        clientType: 'geth',
        network: 'mainnet',
      },
    });

    const res = await POST(req, paramsFor(NODE_ID));
    const data = await res.json();

    expect(res.status).toBe(500);
    expect(data.error).toBeDefined();

    // Nothing that runs strictly after the transaction (e.g. the
    // stalled-status update, which uses queryWithResilience -> mockPgClient)
    // should have executed once the transaction rejected.
    const stalledUpdate = mockPgClient.query.mock.calls.find(([sql]: [string]) =>
      typeof sql === 'string' && sql.includes('SET stalled')
    );
    expect(stalledUpdate).toBeUndefined();
  });

  it('surfaces a failure from the node-resolution step (first statement) as a 500', async () => {
    txClient.query.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('SELECT id FROM skynet.nodes')) {
        throw new Error('deadlock detected');
      }
      return { rows: [] };
    });

    const req = createAuthenticatedRequest('POST', `/api/v1/nodes/${NODE_ID}/heartbeat`, {
      body: { blockHeight: 1000, clientType: 'geth', network: 'mainnet' },
    });

    const res = await POST(req, paramsFor(NODE_ID));
    expect(res.status).toBe(500);

    const metricsInsert = txClient.query.mock.calls.find(([sql]: [string]) =>
      typeof sql === 'string' && sql.includes('INSERT INTO skynet.node_metrics')
    );
    expect(metricsInsert).toBeUndefined();
  });

  it('rejects a heartbeat missing required pre-flight fields', async () => {
    const req = createAuthenticatedRequest('POST', `/api/v1/nodes/${NODE_ID}/heartbeat`, {
      body: { blockHeight: 1000 }, // no clientType, no chainId/network
    });

    const res = await POST(req, paramsFor(NODE_ID));
    expect(res.status).toBe(400);
    expect(mockWithTransaction).not.toHaveBeenCalled();
  });

  // #837: peer_snapshots always had 0 rows because (a) the agent never sent
  // peer detail and lib/heartbeat-normalize.ts had no mapping for it, and
  // (b) even once populated, the INSERT never set peer_enode, which is
  // NOT NULL with no default — every attempt threw and was silently
  // swallowed by this route's own try/catch. These tests exercise the real
  // route + real normalizeHeartbeatBody() with a raw, flat, snake_case
  // `peer_details` body — exactly the shape agent/xdc_health.go now emits —
  // and inspect the actual SQL/params queryWithResilience issues.
  describe('#837 peer_snapshots writer', () => {
    it('inserts peer_snapshots rows with a non-null peer_enode from a raw agent-shaped peer_details payload', async () => {
      const req = createAuthenticatedRequest('POST', `/api/v1/nodes/${NODE_ID}/heartbeat`, {
        body: {
          blockHeight: 1000,
          clientType: 'geth',
          network: 'mainnet',
          // Raw Go-agent shape (flat top-level key, camelCase peer fields —
          // see agent/xdc_health.go PeerDetail).
          peer_details: {
            peers: [
              { enode: 'enode://aaaa@1.2.3.4:30303', ip: '1.2.3.4', client: 'geth', clientVersion: 'geth/v1.10.26', caps: ['eth/66'], direction: 'outbound' },
              { enode: 'enode://bbbb@5.6.7.8:30303', ip: '5.6.7.8', client: 'erigon', clientVersion: 'erigon/2.0.0', caps: ['eth/67'], direction: 'inbound' },
            ],
            diversity: { geth: 1, erigon: 1, nethermind: 0, reth: 0, unknown: 0 },
          },
        },
      });

      const res = await POST(req, paramsFor(NODE_ID));
      expect(res.status).toBe(200);

      const peerInsert = mockPgClient.query.mock.calls.find(
        ([sql]: [string]) => typeof sql === 'string' && sql.includes('INSERT INTO skynet.peer_snapshots')
      );
      expect(peerInsert, 'peer_snapshots INSERT should have run').toBeDefined();

      const [sql, values] = peerInsert!;
      expect(sql).toContain('peer_enode');
      // node_id, then 6 columns per peer row (peer_enode, remote_ip,
      // client_type, client_version, protocols, direction) x 2 peers.
      expect(values).toEqual([
        NODE_ID,
        'enode://aaaa@1.2.3.4:30303', '1.2.3.4', 'geth', 'geth/v1.10.26', ['eth/66'], 'outbound',
        'enode://bbbb@5.6.7.8:30303', '5.6.7.8', 'erigon', 'erigon/2.0.0', ['eth/67'], 'inbound',
      ]);
      // Every value bound to peer_enode must be non-null — this is the exact
      // constraint that used to make every insert throw.
      const enodeValues = [values[1], values[7]];
      expect(enodeValues.every((v: unknown) => typeof v === 'string' && v.length > 0)).toBe(true);
    });

    it('falls back to a synthetic non-null enode when the sender omits it', async () => {
      const req = createAuthenticatedRequest('POST', `/api/v1/nodes/${NODE_ID}/heartbeat`, {
        body: {
          blockHeight: 1000,
          clientType: 'geth',
          network: 'mainnet',
          peerDetails: {
            peers: [{ ip: '9.9.9.9', client: 'unknown', direction: 'outbound' }],
          },
        },
      });

      const res = await POST(req, paramsFor(NODE_ID));
      expect(res.status).toBe(200);

      const peerInsert = mockPgClient.query.mock.calls.find(
        ([sql]: [string]) => typeof sql === 'string' && sql.includes('INSERT INTO skynet.peer_snapshots')
      );
      expect(peerInsert).toBeDefined();
      const enode = peerInsert![1][1];
      expect(typeof enode).toBe('string');
      expect((enode as string).length).toBeGreaterThan(0);
    });

    it('does not attempt a peer_snapshots insert when no peer detail is present (writer stays quiet, not broken)', async () => {
      const req = createAuthenticatedRequest('POST', `/api/v1/nodes/${NODE_ID}/heartbeat`, {
        body: { blockHeight: 1000, clientType: 'geth', network: 'mainnet' },
      });

      const res = await POST(req, paramsFor(NODE_ID));
      expect(res.status).toBe(200);

      const peerInsert = mockPgClient.query.mock.calls.find(
        ([sql]: [string]) => typeof sql === 'string' && sql.includes('INSERT INTO skynet.peer_snapshots')
      );
      expect(peerInsert).toBeUndefined();
    });
  });

  // #852: disk_percent was populated in 0.262% of node_metrics rows and,
  // where present, never changed (min == max per node across the whole
  // table). This sibling route shares the same disk_pct -> system.diskPercent
  // mapping (via normalizeHeartbeatBody) and INSERT shape as
  // /api/v1/nodes/heartbeat, so it needs the same writer-value guard: three
  // consecutive, verbatim Go-agent-shaped bodies with three different
  // disk_pct samples must land as three different bound values, not one
  // frozen constant.
  describe('#852 disk_percent writer', () => {
    it("tracks each heartbeat's own sample instead of freezing at one value", async () => {
      const DISK_PERCENT_PARAM_INDEX = 9; // resolvedId, blockHeight, blockHash, peerCount, isSyncing, clientType, version, cpu_percent, memory_percent, disk_percent, ...
      const samples = [41.7, 52.9, 63.4];
      const observed: unknown[] = [];

      for (const diskPct of samples) {
        txClient.query.mockClear();
        const req = createAuthenticatedRequest('POST', `/api/v1/nodes/${NODE_ID}/heartbeat`, {
          body: {
            node_id: NODE_ID,
            clientType: 'geth',
            network: 'mainnet',
            block_height: 1000,
            disk_pct: diskPct,
            disk_used_gb: (diskPct / 100) * 500,
            disk_total_gb: 500,
            disk_iops: 42,
          },
        });

        const res = await POST(req, paramsFor(NODE_ID));
        expect(res.status).toBe(200);

        const metricsInsert = txClient.query.mock.calls.find(([sql]: [string]) =>
          sql.includes('INSERT INTO skynet.node_metrics')
        );
        expect(metricsInsert, `expected a node_metrics insert for disk_pct=${diskPct}`).toBeDefined();
        const params = metricsInsert![1] as unknown[];
        expect(params[DISK_PERCENT_PARAM_INDEX]).toBe(diskPct);
        observed.push(params[DISK_PERCENT_PARAM_INDEX]);
      }

      expect(new Set(observed).size).toBe(samples.length);
    });
  });
});
