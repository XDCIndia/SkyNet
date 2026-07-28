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
});
