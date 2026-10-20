import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/v2/telemetry/prom/write/route';
import { mockPgPool, mockQuery } from '@/lib/test-utils';
// #1141/#1152: denylist + signing lookups hit the pool; stub so these tests keep their ordered query queues.
vi.mock('@/lib/ingest/denylist', () => ({ checkDenylist: async () => null }));
vi.mock('@/lib/ingest/signing-state', () => ({
  getSigningState: async () => ({ at: 0, secret: null, required: false }),
  resetSigningCache: () => {},
}));
import { resetIngestionGuards } from '@/lib/ingestion-guard';

// #634: Prometheus remote-write ingestion — including an end-to-end test that
// takes a real XDC(geth-fork) `/debug/metrics/prometheus` exposition, encodes
// it the way a Prometheus server / OTel collector remote-write exporter would
// (protobuf WriteRequest + snappy), POSTs it, and asserts the curated fields
// land in skynet.node_metrics.

const NODE_KEY = 'xdc_node_scoped_key';
const MASTER_KEY = 'test_master_key_12345';
const ENDPOINT = 'http://localhost/api/v2/telemetry/prom/write';

// ── Encoders (mirrors what Prometheus remote_write sends) ────────────────────

function varint(n: number): number[] {
  const out: number[] = [];
  let v = BigInt(n);
  while (v > 0x7fn) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

function snappyEncodeLiteral(data: Uint8Array): Uint8Array {
  const out: number[] = [...varint(data.length)];
  let pos = 0;
  while (pos < data.length) {
    const chunk = Math.min(data.length - pos, 60);
    out.push((chunk - 1) << 2);
    for (let i = 0; i < chunk; i++) out.push(data[pos + i]!);
    pos += chunk;
  }
  return new Uint8Array(out);
}

function pbKey(field: number, wire: number): number[] {
  return varint((field << 3) | wire);
}
function pbString(field: number, s: string): number[] {
  const b = new TextEncoder().encode(s);
  return [...pbKey(field, 2), ...varint(b.length), ...b];
}
function pbDouble(field: number, v: number): number[] {
  const buf = new Uint8Array(8);
  new DataView(buf.buffer).setFloat64(0, v, true);
  return [...pbKey(field, 1), ...buf];
}
function pbMessage(field: number, payload: number[]): number[] {
  return [...pbKey(field, 2), ...varint(payload.length), ...payload];
}

function encodeSeries(name: string, labels: Record<string, string>, value: number, timeMs: number): number[] {
  const out = [...pbMessage(1, [...pbString(1, '__name__'), ...pbString(2, name)])];
  for (const [k, v] of Object.entries(labels)) {
    out.push(...pbMessage(1, [...pbString(1, k), ...pbString(2, v)]));
  }
  out.push(...pbMessage(2, [...pbDouble(1, value), ...pbKey(2, 0), ...varint(timeMs)]));
  return out;
}

function encodeWriteRequest(series: number[][]): Uint8Array {
  const out: number[] = [];
  for (const ts of series) out.push(...pbMessage(1, ts));
  return new Uint8Array(out);
}

/** Minimal scrape→remote-write conversion, like a Prometheus server does. */
function expositionToWriteRequest(exposition: string, timeMs: number): Uint8Array {
  const series: number[][] = [];
  for (const line of exposition.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = trimmed.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)\s+([0-9.eE+-]+)$/);
    if (!m) continue;
    series.push(encodeSeries(m[1]!, { job: 'xdc', instance: 'node-1:6060' }, Number(m[2]), timeMs));
  }
  return snappyEncodeLiteral(encodeWriteRequest(series));
}

// ── Request helpers ──────────────────────────────────────────────────────────

function postBinary(apiKey: string | null, body: Uint8Array, headers: Record<string, string> = {}) {
  return new NextRequest(new URL(ENDPOINT), {
    method: 'POST',
    headers: {
      'content-type': 'application/x-protobuf',
      'content-encoding': 'snappy',
      'x-prometheus-remote-write-version': '0.1.0',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      ...headers,
    },
    body: body as unknown as BodyInit,
  });
}

function asNodeKey(permissions = ['metrics']) {
  mockPgPool.query
    .mockResolvedValueOnce({ rows: [{ node_id: 'node-1', permissions }] })
    .mockResolvedValueOnce({ rows: [] });
}

describe('POST /api/v2/telemetry/prom/write (#634)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetIngestionGuards();
  });

  it('end-to-end: geth /debug/metrics/prometheus → remote_write → node_metrics', async () => {
    // Realistic XDC (geth-fork) exposition as scraped from :6060/debug/metrics/prometheus
    const exposition = `
# TYPE chain_head_block gauge
chain_head_block 8123412
# TYPE chain_head_header gauge
chain_head_header 8123412
# TYPE p2p_peers gauge
p2p_peers 47
# TYPE txpool_pending gauge
txpool_pending 19
# TYPE txpool_queued gauge
txpool_queued 4
# TYPE go_goroutines gauge
go_goroutines 812
# TYPE db_compaction_time_meter counter
db_compaction_time_meter 9918273
`;
    asNodeKey();
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'node-1' }], rowCount: 1 }) // node binding
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }); // node_metrics INSERT

    const body = expositionToWriteRequest(exposition, 1700000000000);
    const res = await POST(postBinary(NODE_KEY, body));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({ ok: true, nodeId: 'node-1', stored: true, mappedCount: 5, droppedCount: 2 });

    const [sql, params] = mockQuery.mock.calls[1] as [string, unknown[]];
    expect(sql).toContain('INSERT INTO skynet.node_metrics');
    expect(params).toEqual([
      'node-1', // node_id (identity binding via API key)
      8123412, // block_height
      100, // sync_percent (block == header)
      47, // peer_count
      19, // tx_pool_pending
      4, // tx_pool_queued
      false, // is_syncing
      new Date(1700000000000), // collected_at from sample timestamps
    ]);
  });

  it('401 without a token', async () => {
    const res = await POST(postBinary(null, new Uint8Array([1, 0])));
    expect(res.status).toBe(401);
  });

  it('403 without metrics scope', async () => {
    asNodeKey(['heartbeat']);
    const res = await POST(postBinary(NODE_KEY, expositionToWriteRequest('p2p_peers 5', 1)));
    expect(res.status).toBe(403);
  });

  it('400 on a corrupt snappy/protobuf body', async () => {
    asNodeKey();
    const res = await POST(postBinary(NODE_KEY, new Uint8Array([0xff, 0xff, 0xff, 0xff])));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('BAD_REQUEST');
  });

  it('400 on an empty body', async () => {
    asNodeKey();
    const res = await POST(postBinary(NODE_KEY, new Uint8Array([])));
    expect(res.status).toBe(400);
  });

  it('200 for a batch of only unmapped metrics stores nothing', async () => {
    asNodeKey();
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 'node-1' }], rowCount: 1 }); // node binding only
    const res = await POST(postBinary(NODE_KEY, expositionToWriteRequest('go_goroutines 812', 1)));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json).toMatchObject({ stored: false, mappedCount: 0, droppedCount: 1 });
    expect(mockQuery).toHaveBeenCalledTimes(1); // no INSERT
  });

  it('409 when the node cannot be resolved (master key, unknown x-node-id)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const res = await POST(
      postBinary(MASTER_KEY, expositionToWriteRequest('p2p_peers 5', 1), { 'x-node-id': 'ghost' })
    );
    expect(res.status).toBe(409);
  });
});
