import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v2/telemetry/otlp/v1/metrics/route';
import { createMockRequest, mockPgPool, mockQuery } from '@/lib/test-utils';
// #1141/#1152: denylist + signing lookups hit the pool; stub so these tests keep their ordered query queues.
vi.mock('@/lib/ingest/denylist', () => ({ checkDenylist: async () => null }));
vi.mock('@/lib/ingest/signing-state', () => ({
  getSigningState: async () => ({ at: 0, secret: null, required: false }),
  resetSigningCache: () => {},
}));
import { resetIngestionGuards } from '@/lib/ingestion-guard';

// #634: OTLP/HTTP+JSON metrics ingestion — auth, node binding, curated mapping.

const NODE_KEY = 'xdc_node_scoped_key';
const MASTER_KEY = 'test_master_key_12345';
const ENDPOINT = 'http://localhost/api/v2/telemetry/otlp/v1/metrics';

const OTLP_BODY = {
  resourceMetrics: [
    {
      scopeMetrics: [
        {
          metrics: [
            { name: 'chain_head_block', gauge: { dataPoints: [{ asInt: '12345' }] } },
            { name: 'p2p_peers', gauge: { dataPoints: [{ asDouble: 25 }] } },
            { name: 'go_goroutines', gauge: { dataPoints: [{ asDouble: 512 }] } }, // dropped
          ],
        },
      ],
    },
  ],
};

function asNodeKey(permissions = ['metrics']) {
  mockPgPool.query
    .mockResolvedValueOnce({ rows: [{ node_id: 'node-1', permissions }] })
    .mockResolvedValueOnce({ rows: [] }); // last_used_at update
}

function post(apiKey: string | null, body: unknown = OTLP_BODY, headers: Record<string, string> = {}) {
  return createMockRequest('POST', ENDPOINT, {
    headers: { ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}), ...headers },
    body: body as Record<string, unknown>,
  });
}

describe('POST /api/v2/telemetry/otlp/v1/metrics (#634)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetIngestionGuards();
  });

  it('200: node key ingests mapped metrics into skynet.node_metrics', async () => {
    asNodeKey();
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'node-1' }], rowCount: 1 }) // node binding
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }); // node_metrics INSERT
    const res = await POST(post(NODE_KEY));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, nodeId: 'node-1', stored: true, mappedCount: 2, droppedCount: 1 });

    const [sql, params] = mockQuery.mock.calls[1] as [string, unknown[]];
    expect(sql).toContain('INSERT INTO skynet.node_metrics');
    expect(params[0]).toBe('node-1');
    expect(params[1]).toBe(12345); // block_height
    expect(params[3]).toBe(25); // peer_count
  });

  it('200: master key binds via x-node-id', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'uuid-9' }], rowCount: 1 }) // resolve by name/id
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }); // INSERT
    const res = await POST(post(MASTER_KEY, OTLP_BODY, { 'x-node-id': 'my-node' }));
    expect(res.status).toBe(200);
    const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('FROM skynet.nodes');
    expect(params[0]).toBe('my-node');
  });

  it('409: master key without x-node-id', async () => {
    const res = await POST(post(MASTER_KEY));
    expect(res.status).toBe(409);
  });

  it('409: node key whose bound node is not registered', async () => {
    asNodeKey();
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const res = await POST(post(NODE_KEY));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe('NODE_UNRESOLVED');
  });

  it('403: key without metrics scope', async () => {
    asNodeKey(['heartbeat']);
    const res = await POST(post(NODE_KEY));
    expect(res.status).toBe(403);
  });

  it('200: metrics:write scope accepted', async () => {
    asNodeKey(['metrics:write']);
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'node-1' }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 });
    const res = await POST(post(NODE_KEY));
    expect(res.status).toBe(200);
  });

  it('401 without a token', async () => {
    const res = await POST(post(null));
    expect(res.status).toBe(401);
  });

  it('400 on invalid JSON', async () => {
    asNodeKey();
    const req = new (await import('next/server')).NextRequest(new URL(ENDPOINT), {
      method: 'POST',
      headers: { Authorization: `Bearer ${NODE_KEY}` },
      body: '{not json',
    });
    const res = await POST(req);
    expect(res.status).toBe(400);
  });

  it('400 on structurally invalid OTLP payload', async () => {
    asNodeKey();
    const res = await POST(post(NODE_KEY, { resourceMetrics: 'nope' }));
    expect(res.status).toBe(400);
  });

  it('415 on OTLP protobuf content type', async () => {
    asNodeKey();
    const res = await POST(post(NODE_KEY, OTLP_BODY, { 'content-type': 'application/x-protobuf' }));
    expect(res.status).toBe(415);
  });

  it('413 when the batch exceeds the cardinality cap', async () => {
    asNodeKey();
    const big = {
      resourceMetrics: [
        {
          scopeMetrics: [
            {
              metrics: [
                {
                  name: 'p2p_peers',
                  gauge: {
                    dataPoints: Array.from({ length: 5001 }, (_, i) => ({ asInt: i })),
                  },
                },
              ],
            },
          ],
        },
      ],
    };
    const res = await POST(post(NODE_KEY, big));
    expect(res.status).toBe(413);
    const body = await res.json();
    expect(body.code).toBe('BATCH_TOO_LARGE');
  });
});
