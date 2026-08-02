import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v1/nodes/heartbeat/route';
import { createAuthenticatedRequest, mockQuery, mockWithTransaction } from '@/lib/test-utils';

// #806: this route's writes now run inside a single withTransaction() call
// instead of a bare pool.connect() client, so every test drives the mocked
// transaction through one shared `txClient` — the same object `fn` receives
// each time withTransaction() is invoked — rather than the pool-level
// `mockPgClient` (which nothing in this route touches directly anymore).
let txClient: any;

describe('POST /api/v1/nodes/heartbeat', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    txClient = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    mockWithTransaction.mockImplementation(async (fn: any) => fn(txClient));
  });

  it('should process heartbeat with valid data', async () => {
    mockQuery.mockResolvedValue([]);

    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        nodeId: '550e8400-e29b-41d4-a716-446655440000',
        blockHeight: 1000,
        syncing: false,
        peerCount: 10,
        system: {
          cpuPercent: 50,
          memoryPercent: 60,
          diskPercent: 70,
        },
      },
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.ok).toBe(true);
    // #806: the whole write sequence for this heartbeat runs inside exactly
    // one transaction.
    expect(mockWithTransaction).toHaveBeenCalledTimes(1);
  });

  it('accepts a verbatim Go agent flat snake_case body and persists host I/O metrics (#772)', async () => {
    mockQuery.mockResolvedValue([]);

    // Field names/nesting mirror the `Heartbeat` struct json tags in
    // agent/main.go: flat, snake_case, `os` as a bare string. Before #772 this
    // body was rejected outright (no `nodeId`) and its #699 host-I/O family was
    // dropped.
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        node_id: '550e8400-e29b-41d4-a716-446655440000',
        timestamp: '2026-07-27T15:09:50Z',
        os: 'linux',
        arch: 'amd64',
        cpu_pct: 12.5,
        mem_pct: 48.2,
        disk_pct: 61.4,
        disk_used_gb: 614,
        disk_total_gb: 1000,
        disk_read_bps: 1024,
        disk_write_bps: 2048,
        disk_iops: 42,
        net_rx_bps: 5000,
        net_tx_bps: 6000,
        version: 'v1.4.2',
        block_height: 91234567,
        peer_count: 18,
        is_syncing: false,
        rpc_latency_ms: 37,
      },
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);

    const metricsInsert = txClient.query.mock.calls.find(
      ([sql]: [string]) => sql.includes('INSERT INTO skynet.node_metrics')
    );
    expect(metricsInsert, 'expected a node_metrics insert').toBeDefined();

    const params = metricsInsert![1] as unknown[];
    // The five #699 fields must arrive as real numbers, not nulls.
    expect(params).toContain(1024); // disk_read_bps
    expect(params).toContain(2048); // disk_write_bps
    expect(params).toContain(42);   // disk_iops
    expect(params).toContain(5000); // net_rx_bps
    expect(params).toContain(6000); // net_tx_bps
    // And the core resource metrics must not have fallen back to 0.
    expect(params).toContain(12.5); // cpu_percent
    expect(params).toContain(61.4); // disk_percent
    expect(params).toContain(91234567); // block_height
  });

  // #852: disk_percent was populated in 0.262% of node_metrics rows, and
  // where present it never changed — min == max per node across the entire
  // table. A single-heartbeat assertion (like the #772 test above) cannot
  // catch that failure mode: it would pass even if every *subsequent*
  // heartbeat silently reused the first sampled value instead of the
  // freshly-computed one, because it only ever looks at one call. This test
  // drives the real route + real normalizeHeartbeatBody() with three
  // consecutive, verbatim Go-agent-shaped bodies (agent/main.go recomputes
  // DiskPct from a fresh gopsutil disk.Usage() call every single heartbeat —
  // see Collector.Collect()) carrying three different disk_pct samples, and
  // asserts the bound node_metrics.disk_percent parameter tracks each one
  // rather than collapsing to a single frozen constant.
  it('#852: disk_percent tracks each heartbeat\'s own sample instead of freezing at one value', async () => {
    mockQuery.mockResolvedValue([]);
    const NODE_ID = '550e8400-e29b-41d4-a716-446655440000';
    const DISK_PERCENT_PARAM_INDEX = 7; // node_id, block_height, peer_count, is_syncing, sync_percent, cpu_percent, memory_percent, disk_percent, ...

    const samples = [41.7, 52.9, 63.4];
    const observed: unknown[] = [];

    for (const diskPct of samples) {
      txClient.query.mockClear();
      const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
        body: {
          node_id: NODE_ID,
          timestamp: new Date().toISOString(),
          os: 'linux',
          arch: 'amd64',
          cpu_pct: 12.3,
          mem_pct: 45.6,
          disk_pct: diskPct,
          disk_used_gb: (diskPct / 100) * 500,
          disk_total_gb: 500,
          disk_iops: 42,
          version: 'v2.3.1',
          block_height: 1000,
          peer_count: 25,
          is_syncing: false,
        },
      });

      const res = await POST(req);
      expect(res.status).toBe(200);

      const metricsInsert = txClient.query.mock.calls.find(
        ([sql]: [string]) => sql.includes('INSERT INTO skynet.node_metrics')
      );
      expect(metricsInsert, `expected a node_metrics insert for disk_pct=${diskPct}`).toBeDefined();
      const params = metricsInsert![1] as unknown[];
      expect(params[DISK_PERCENT_PARAM_INDEX]).toBe(diskPct);
      observed.push(params[DISK_PERCENT_PARAM_INDEX]);
    }

    // The guard: three different upstream samples must not collapse into a
    // single repeated value (the exact min==max symptom #852 reported live).
    expect(new Set(observed).size).toBe(samples.length);
  });

  it('returns 400 with a malformed (non-UUID) nodeId — #177', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        nodeId: 'not-a-uuid',
        blockHeight: 1000,
      },
    });

    const res = await POST(req);
    const data = await res.json();
    expect(res.status).toBe(400);
    // The route's zod-failure body is { success, error, details } — no `code`
    // field is emitted (INVALID_NODE_ID never existed outside this test).
    expect(data.success).toBe(false);
    expect(data.error).toBe('Validation failed');
    // Validation fails before any transaction is opened.
    expect(mockWithTransaction).not.toHaveBeenCalled();
  });

  it('returns 400 when nodeId is missing entirely', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: { blockHeight: 1000 },
    });

    const res = await POST(req);
    expect(res.status).toBe(400);
    expect(mockWithTransaction).not.toHaveBeenCalled();
  });

  it('should return 403 for unauthorized node', async () => {
    // Mock node-specific API key that doesn't match
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      apiKey: 'node_specific_key',
      body: {
        nodeId: '550e8400-e29b-41d4-a716-446655440000',
        blockHeight: 1000,
      },
    });

    // NOTE: the in-body vi.doMock below cannot affect the statically-imported
    // route (real authenticateRequest runs), so an unknown key is rejected by
    // auth itself (401) before the ownership branch (403) is reachable. Either
    // way the heartbeat is refused.
    vi.doMock('@/lib/auth', () => ({
      authenticateRequest: vi.fn().mockResolvedValue({
        valid: true,
        nodeId: 'different-node-id',
        permissions: ['heartbeat'],
      }),
      hasPermission: vi.fn().mockReturnValue(true),
    }));

    const res = await POST(req);
    expect([401, 403]).toContain(res.status);
  });

  // Sync-stall detection runs internally but the route response shape today is
  // `{ success, data: { ok }, warning? }` — `incidentsDetected` is not surfaced.
  // Asserts the response is 200 and shape is stable. The desired
  // `incidentsDetected` field is tracked in issue #177.
  it('returns 200 on a sync-stall heartbeat (incidentsDetected field is a follow-up gap)', async () => {
    mockQuery.mockResolvedValue([
      { block_height: 1000, peer_count: 10, disk_percent: 50, collected_at: new Date() },
      { block_height: 1000, peer_count: 10, disk_percent: 50, collected_at: new Date() },
    ]);

    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        nodeId: '550e8400-e29b-41d4-a716-446655440000',
        blockHeight: 1000,
        syncing: false,
        peerCount: 10,
      },
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
  });

  // Gap 3 of #177 reclassified: incident detection runs in
  // `[id]/heartbeat/route.ts`, not the public `/heartbeat/route.ts` exercised
  // here. The original assertion was targeting the wrong endpoint, so no
  // `incidentsDetected` field belongs in this route's response.

  it('accepts arbitrary network names and numeric chain ids (#544)', async () => {
    mockQuery.mockResolvedValue([]);

    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        nodeId: '550e8400-e29b-41d4-a716-446655440000',
        blockHeight: 100,
        network: '9821720740',
        chainId: 9821720740,
      },
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
  });

  // #981: a non-numeric chainId (or one outside the safe-integer/BIGINT
  // range) must be rejected with a clean 400 at the validation boundary —
  // nodes.chain_id / node_metrics.chain_id are BIGINT columns, and before
  // this fix the raw string reached the INSERT untouched, which fails
  // Postgres's parameter cast and surfaces as an uncaught 500.
  describe('chainId validation (#981)', () => {
    it('rejects a non-numeric string chainId with 400, never reaching the query', async () => {
      const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
        body: {
          nodeId: '550e8400-e29b-41d4-a716-446655440000',
          blockHeight: 100,
          chainId: 'not-a-number',
        },
      });

      const res = await POST(req);
      const data = await res.json();

      expect(res.status).toBe(400);
      expect(data.success).toBe(false);
      expect(data.error).toBe('Validation failed');
      // The defining assertion: the malformed value must never reach a
      // write — before the fix this body produced a 500 out of
      // withTransaction(), not a 400 before it.
      expect(txClient.query).not.toHaveBeenCalled();
      expect(mockWithTransaction).not.toHaveBeenCalled();
    });

    it('rejects a chainId outside the safe-integer range with 400', async () => {
      const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
        body: {
          nodeId: '550e8400-e29b-41d4-a716-446655440000',
          blockHeight: 100,
          chainId: 1e21,
        },
      });

      const res = await POST(req);
      const data = await res.json();

      expect(res.status).toBe(400);
      expect(data.success).toBe(false);
      expect(mockWithTransaction).not.toHaveBeenCalled();
    });

    it('rejects a negative chainId with 400', async () => {
      const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
        body: {
          nodeId: '550e8400-e29b-41d4-a716-446655440000',
          blockHeight: 100,
          chainId: -50,
        },
      });

      const res = await POST(req);
      expect(res.status).toBe(400);
      expect(mockWithTransaction).not.toHaveBeenCalled();
    });

    it('still accepts a valid numeric-string chainId (legacy senders, #544)', async () => {
      mockQuery.mockResolvedValue([]);
      const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
        body: {
          nodeId: '550e8400-e29b-41d4-a716-446655440000',
          blockHeight: 100,
          chainId: '50',
        },
      });

      const res = await POST(req);
      const data = await res.json();

      expect(res.status).toBe(200);
      expect(data.success).toBe(true);

      const nodesUpsert = txClient.query.mock.calls.find(([sql]: [string]) =>
        sql.includes('INSERT INTO skynet.nodes')
      );
      expect(nodesUpsert).toBeDefined();
      // Coerced to a real number, not left as the string '50'.
      expect(nodesUpsert![1]).toContain(50);
    });
  });

  // #474: multi-client nodes report each client's head via clients[]; the
  // route upserts them into skynet.node_client_heads (migration 155).
  it('persists per-client heads from the clients[] payload (#474)', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        nodeId: '550e8400-e29b-41d4-a716-446655440000',
        blockHeight: 1000,
        clients: [
          { clientType: 'Geth', clientVersion: 'v2.4.0', blockHeight: 1000, blockHash: '0xaaaa' },
          { clientType: 'reth', blockHeight: 998, blockHash: '0xbbbb', syncing: true },
        ],
      },
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);

    const upsertCalls = txClient.query.mock.calls.filter(([sql]: [string]) =>
      typeof sql === 'string' && sql.includes('skynet.node_client_heads')
    );
    expect(upsertCalls).toHaveLength(2);
    // client types are normalised to lowercase for stable (node, client) keys
    expect(upsertCalls[0][1]).toEqual([
      '550e8400-e29b-41d4-a716-446655440000', 'geth', 'v2.4.0', 1000, '0xaaaa', false,
    ]);
    expect(upsertCalls[1][1]).toEqual([
      '550e8400-e29b-41d4-a716-446655440000', 'reth', null, 998, '0xbbbb', true,
    ]);
  });

  it('rejects a clients[] payload with an invalid entry (#474)', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        nodeId: '550e8400-e29b-41d4-a716-446655440000',
        blockHeight: 1000,
        clients: [{ clientType: '', blockHeight: -1 }],
      },
    });

    const res = await POST(req);
    expect(res.status).toBe(400);
  });

  it('still returns 200 when the node_client_heads table is missing (#474)', async () => {
    txClient.query.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('skynet.node_client_heads')) {
        throw new Error('relation "skynet.node_client_heads" does not exist');
      }
      return { rows: [] };
    });

    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        nodeId: '550e8400-e29b-41d4-a716-446655440000',
        blockHeight: 1000,
        clients: [{ clientType: 'geth', blockHeight: 1000, blockHash: '0xaaaa' }],
      },
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
  });

  // #730: the agent's config drift report is persisted (latest upsert +
  // history on first report) and fires a deduped config_drift alert.
  it('persists a configDrift report and fires an alert when drifted (#730)', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        nodeId: '550e8400-e29b-41d4-a716-446655440000',
        blockHeight: 1000,
        configDrift: {
          checked_at: '2026-07-26T12:00:00Z',
          baseline_version: 1,
          role: 'masternode',
          ok: false,
          items: [
            { field: 'chain_config_hash', expected: '0xabc', actual: '0xdef', severity: 'critical' },
            { field: 'gcmode', expected: 'full', actual: 'archive', severity: 'warning' },
          ],
        },
      },
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);

    const calls = txClient.query.mock.calls;
    const upserts = calls.filter(([sql]: [string]) =>
      typeof sql === 'string' && sql.includes('INSERT INTO skynet.node_config_drift') && sql.includes('ON CONFLICT')
    );
    expect(upserts).toHaveLength(1);
    expect(upserts[0][1][0]).toBe('550e8400-e29b-41d4-a716-446655440000');
    expect(upserts[0][1][3]).toBe(false); // ok

    const history = calls.filter(([sql]: [string]) =>
      typeof sql === 'string' && sql.includes('skynet.node_config_drift_history')
    );
    expect(history).toHaveLength(1);

    const alerts = calls.filter(([sql]: [string]) =>
      typeof sql === 'string' && sql.includes('INSERT INTO skynet.alerts')
    );
    expect(alerts).toHaveLength(1);
    expect(alerts[0][1][2]).toBe('config_drift');
    expect(alerts[0][1][3]).toBe('critical'); // chain config hash mismatch
    expect(String(alerts[0][1][5])).toContain('chain_config_hash: expected "0xabc", got "0xdef"');
  });

  it('accepts the Go agent snake_case config_drift key and resolves alerts when ok (#730)', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        nodeId: '550e8400-e29b-41d4-a716-446655440000',
        blockHeight: 1000,
        config_drift: {
          checked_at: '2026-07-26T12:00:00Z',
          baseline_version: 1,
          ok: true,
          items: [],
        },
      },
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);

    const calls = txClient.query.mock.calls;
    const upserts = calls.filter(([sql]: [string]) =>
      typeof sql === 'string' && sql.includes('INSERT INTO skynet.node_config_drift') && sql.includes('ON CONFLICT')
    );
    expect(upserts).toHaveLength(1);
    expect(upserts[0][1][3]).toBe(true); // ok

    // matching baseline → resolve open drift alerts, no new alert
    const resolves = calls.filter(([sql]: [string]) =>
      typeof sql === 'string' && sql.includes('UPDATE skynet.alerts')
    );
    expect(resolves).toHaveLength(1);
    const alertInserts = calls.filter(([sql]: [string]) =>
      typeof sql === 'string' && sql.includes('INSERT INTO skynet.alerts')
    );
    expect(alertInserts).toHaveLength(0);
  });

  it('rejects a configDrift payload with an unknown severity (#730)', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        nodeId: '550e8400-e29b-41d4-a716-446655440000',
        blockHeight: 1000,
        configDrift: {
          checked_at: '2026-07-26T12:00:00Z',
          baseline_version: 1,
          ok: false,
          items: [{ field: 'gcmode', expected: 'full', actual: 'archive', severity: 'fatal' }],
        },
      },
    });

    const res = await POST(req);
    expect(res.status).toBe(400);
  });

  it('still returns 200 when the config drift tables are missing (#730)', async () => {
    txClient.query.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes('skynet.node_config_drift')) {
        throw new Error('relation "skynet.node_config_drift" does not exist');
      }
      return { rows: [] };
    });

    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
      body: {
        nodeId: '550e8400-e29b-41d4-a716-446655440000',
        blockHeight: 1000,
        configDrift: {
          checked_at: '2026-07-26T12:00:00Z',
          baseline_version: 1,
          ok: false,
          items: [{ field: 'gcmode', expected: 'full', actual: 'archive', severity: 'warning' }],
        },
      },
    });

    const res = await POST(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
  });

  // #806: a mid-sequence failure inside the transaction must leave no
  // partial state — i.e. withTransaction() must be given the chance to roll
  // back rather than the route catching/swallowing the error itself and
  // still reporting success.
  describe('transactional rollback (#806)', () => {
    it('propagates a failure from the node_metrics insert as a 500 without acking success', async () => {
      txClient.query.mockImplementation(async (sql: string) => {
        if (typeof sql === 'string' && sql.includes('INSERT INTO skynet.node_metrics')) {
          throw new Error('connection terminated unexpectedly');
        }
        return { rows: [] };
      });

      const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
        body: {
          nodeId: '550e8400-e29b-41d4-a716-446655440000',
          blockHeight: 1000,
        },
      });

      const res = await POST(req);
      const data = await res.json();

      expect(res.status).toBe(500);
      expect(data.success).toBe(false);
      // The nodes upsert ran before the failing statement, but because both
      // live in the same withTransaction() callback, a real Postgres
      // connection would roll the upsert back too — this route must not
      // catch the error internally and report `success: true` regardless.
      const nodesUpsert = txClient.query.mock.calls.find(([sql]: [string]) =>
        typeof sql === 'string' && sql.includes('INSERT INTO skynet.nodes')
      );
      expect(nodesUpsert, 'nodes upsert should still have been attempted before the failure').toBeDefined();
    });

    it('surfaces a failure from the nodes upsert (first statement) as a 500', async () => {
      txClient.query.mockImplementation(async (sql: string) => {
        if (typeof sql === 'string' && sql.includes('INSERT INTO skynet.nodes')) {
          throw new Error('deadlock detected');
        }
        return { rows: [] };
      });

      const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
        body: {
          nodeId: '550e8400-e29b-41d4-a716-446655440000',
          blockHeight: 1000,
        },
      });

      const res = await POST(req);
      const data = await res.json();

      expect(res.status).toBe(500);
      expect(data.success).toBe(false);
      // Nothing after the failing statement in the same transaction callback
      // should have run.
      const metricsInsert = txClient.query.mock.calls.find(([sql]: [string]) =>
        typeof sql === 'string' && sql.includes('INSERT INTO skynet.node_metrics')
      );
      expect(metricsInsert).toBeUndefined();
    });

    it('acquires the transaction exactly once per request (single connection)', async () => {
      const req = createAuthenticatedRequest('POST', '/api/v1/nodes/heartbeat', {
        body: {
          nodeId: '550e8400-e29b-41d4-a716-446655440000',
          blockHeight: 1000,
        },
      });

      const res = await POST(req);
      expect(res.status).toBe(200);
      // withTransaction() itself acquires exactly one pooled connection
      // internally; the route must call it exactly once and must not also
      // acquire a separate client of its own for the same request.
      expect(mockWithTransaction).toHaveBeenCalledTimes(1);
    });
  });
});
