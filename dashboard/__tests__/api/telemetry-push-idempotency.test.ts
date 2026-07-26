/**
 * Route tests for #732 — ingestion dedup + per-tenant quotas on
 * POST /api/v2/telemetry/push and usage visibility on
 * GET /api/v2/telemetry/usage.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { POST } from '@/app/api/v2/telemetry/push/route';
import { GET } from '@/app/api/v2/telemetry/usage/route';
import { createMockRequest, mockPgPool, mockQuery } from '@/lib/test-utils';
import { resetIngestionGuards } from '@/lib/ingestion-guard';

const MASTER_KEY = 'test_master_key_12345';
const NODE_KEY = 'xdc_node_scoped_key';

const ENV_KEYS = [
  'INGEST_MAX_SAMPLES_PER_SEC',
  'INGEST_MAX_ACTIVE_SERIES',
  'INGEST_SERIES_WINDOW_SECONDS',
  'INGEST_DEDUP_WINDOW_SECONDS',
] as const;
const savedEnv: Record<string, string | undefined> = {};

function pushReq(apiKey: string, body?: Record<string, unknown>, headers?: Record<string, string>) {
  return createMockRequest('POST', 'http://localhost/api/v2/telemetry/push', {
    headers: { Authorization: `Bearer ${apiKey}`, ...headers },
    body: body ?? { nodeId: 'node-1', blockNumber: 100, peers: 5, isSyncing: false },
  });
}

/** Queue the mock-query sequence for one accepted master-key push. */
function queueAcceptedPush() {
  mockQuery
    .mockResolvedValueOnce({ rows: [{ idempotency_key: 'k' }], rowCount: 1 }) // idempotency INSERT (first delivery)
    .mockResolvedValueOnce({ rows: [], rowCount: 1 }) // nodes UPDATE
    .mockResolvedValueOnce({ rows: [], rowCount: 1 }); // metrics_history INSERT
}

beforeEach(() => {
  vi.clearAllMocks();
  resetIngestionGuards();
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

describe('idempotent ingestion (#732)', () => {
  it('stores the first delivery and reports ok without a duplicate flag', async () => {
    queueAcceptedPush();
    const res = await POST(pushReq(MASTER_KEY));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.duplicate).toBeUndefined();
    // idempotency INSERT + nodes UPDATE + metrics_history INSERT
    expect(mockQuery).toHaveBeenCalledTimes(3);
  });

  it('collapses a retried delivery (client Idempotency-Key) to exactly one stored row', async () => {
    // First delivery stores the sample.
    queueAcceptedPush();
    const first = await POST(pushReq(MASTER_KEY, undefined, { 'Idempotency-Key': 'retry-1' }));
    expect(first.status).toBe(200);

    // Retry of the SAME sample: idempotency INSERT conflicts → acknowledged
    // as duplicate; nodes UPDATE / metrics_history INSERT must NOT run again.
    mockQuery
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // idempotency conflict
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }); // delivery_count bump
    const retry = await POST(pushReq(MASTER_KEY, undefined, { 'Idempotency-Key': 'retry-1' }));
    expect(retry.status).toBe(200);
    const body = await retry.json();
    expect(body.ok).toBe(true);
    expect(body.duplicate).toBe(true);
    expect(body.code).toBe('DUPLICATE_DELIVERY');

    const writes = mockQuery.mock.calls.filter(([sql]: [string]) =>
      sql.includes('UPDATE skynet.nodes') || sql.includes('metrics_history')
    );
    expect(writes).toHaveLength(2); // one UPDATE + one INSERT from the first delivery only
  });

  it('collapses a dual-write with no client key via the derived key', async () => {
    // Both deliveries carry the identical payload in the same dedup window.
    queueAcceptedPush();
    const a = await POST(pushReq(MASTER_KEY, undefined, undefined));
    expect(a.status).toBe(200);
    const insertParams = mockQuery.mock.calls[0][1] as string[];
    expect(insertParams[0]).toMatch(/^d_[0-9a-f]{32}$/);

    mockQuery
      .mockResolvedValueOnce({ rows: [], rowCount: 0 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });
    const b = await POST(pushReq(MASTER_KEY, undefined, undefined));
    expect(b.status).toBe(200);
    expect((await b.json()).duplicate).toBe(true);
  });

  it('records the key fingerprint, never the raw token', async () => {
    queueAcceptedPush();
    await POST(pushReq(MASTER_KEY));
    const insertParams = mockQuery.mock.calls[0][1] as string[];
    expect(insertParams[1]).toMatch(/^[0-9a-f]{16}$/);
    expect(insertParams.join(' ')).not.toContain(MASTER_KEY);
  });
});

describe('per-tenant quotas (#732)', () => {
  it('rejects with 429 QUOTA_EXCEEDED when samples/sec is exceeded', async () => {
    process.env.INGEST_MAX_SAMPLES_PER_SEC = '1'; // burst = 2
    queueAcceptedPush();
    queueAcceptedPush();
    expect((await POST(pushReq(MASTER_KEY))).status).toBe(200);
    expect((await POST(pushReq(MASTER_KEY))).status).toBe(200);

    const res = await POST(pushReq(MASTER_KEY));
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.code).toBe('QUOTA_EXCEEDED');
    expect(body.reason).toBe('samples_per_sec');
    expect(body.limit).toBe(1);
    // rejected before any idempotency/persist query ran for it
    expect(mockQuery).toHaveBeenCalledTimes(6);
  });

  it('rejects with 429 QUOTA_EXCEEDED when active series cap is exceeded', async () => {
    process.env.INGEST_MAX_ACTIVE_SERIES = '1';
    queueAcceptedPush();
    expect((await POST(pushReq(MASTER_KEY))).status).toBe(200); // node-1 series

    const res = await POST(pushReq(MASTER_KEY, { nodeId: 'node-2', blockNumber: 100 }));
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body.code).toBe('QUOTA_EXCEEDED');
    expect(body.reason).toBe('active_series');
    expect(body.limit).toBe(1);
  });

  it('quota rejection of one key does not affect other keys', async () => {
    process.env.INGEST_MAX_SAMPLES_PER_SEC = '1'; // burst = 2
    queueAcceptedPush();
    queueAcceptedPush();
    await POST(pushReq(MASTER_KEY));
    await POST(pushReq(MASTER_KEY));
    expect((await POST(pushReq(MASTER_KEY))).status).toBe(429);

    // A different (node-scoped) key still ingests fine.
    mockPgPool.query
      .mockResolvedValueOnce({ rows: [{ node_id: 'node-1', permissions: ['metrics'] }] })
      .mockResolvedValueOnce({ rows: [] });
    mockQuery
      .mockResolvedValueOnce({ rows: [{ '?column?': 1 }], rowCount: 1 }) // ownership
      .mockResolvedValueOnce({ rows: [{ idempotency_key: 'k' }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });
    const res = await POST(pushReq(NODE_KEY));
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
  });
});

describe('GET /api/v2/telemetry/usage (#732)', () => {
  it('exposes per-key usage and the configured limits to a master key', async () => {
    queueAcceptedPush();
    await POST(pushReq(MASTER_KEY));

    const res = await GET(
      createMockRequest('GET', 'http://localhost/api/v2/telemetry/usage', {
        headers: { Authorization: `Bearer ${MASTER_KEY}` },
      })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.limits.maxSamplesPerSec).toBeGreaterThan(0);
    const mine = body.data.keys.find((k: any) => k.acceptedTotal === 1);
    expect(mine).toBeDefined();
    expect(mine.keyFingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(mine.activeSeries).toBe(1);
    expect(JSON.stringify(body)).not.toContain(MASTER_KEY);
  });

  it('scopes a node key to its own usage row', async () => {
    // Generate usage for the master key first.
    queueAcceptedPush();
    await POST(pushReq(MASTER_KEY));

    mockPgPool.query
      .mockResolvedValueOnce({ rows: [{ node_id: 'node-1', permissions: ['metrics'] }] })
      .mockResolvedValueOnce({ rows: [] });
    const res = await GET(
      createMockRequest('GET', 'http://localhost/api/v2/telemetry/usage', {
        headers: { Authorization: `Bearer ${NODE_KEY}` },
      })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    // The node key has no recorded usage — it must NOT see the master key's row.
    expect(body.data.keys).toEqual([]);
  });

  it('401 without a token', async () => {
    const res = await GET(createMockRequest('GET', 'http://localhost/api/v2/telemetry/usage'));
    expect(res.status).toBe(401);
  });
});
