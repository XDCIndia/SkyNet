/**
 * #1175 — propagation latency by block size / gas / tx-count bucket.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'path';
import {
  BUCKET_EDGES,
  bucketLabels,
  bucketSql,
  isBucketDimension,
  propagationBuckets,
} from '@/lib/db/queries/block-propagation-buckets';
import { blockSizeBytes } from '@/lib/chain-indexer';
import { GET } from '@/app/api/v1/network/propagation/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

describe('bucket edges and labels', () => {
  it('has strictly ascending edges starting at 0 and one label per bucket', () => {
    for (const by of ['size', 'gas', 'txs'] as const) {
      const e = BUCKET_EDGES[by];
      expect(e[0]).toBe(0);
      expect(e.every((v, i) => i === 0 || v > e[i - 1]!)).toBe(true);
      expect(bucketLabels(by)).toHaveLength(e.length);
    }
  });

  it('labels edges readably', () => {
    expect(bucketLabels('size')).toEqual(['0 B - 2 KiB', '2 KiB - 10 KiB', '10 KiB - 25 KiB', '25 KiB - 100 KiB', '100 KiB+']);
    expect(bucketLabels('txs')).toEqual(['0', '1-9', '10-49', '50-199', '200+']);
  });

  it('accepts only size|gas|txs', () => {
    expect(isBucketDimension('size')).toBe(true);
    expect(isBucketDimension('bytes')).toBe(false);
    expect(isBucketDimension('size; DROP TABLE x')).toBe(false);
  });

  it('excludes null values and uses the whitelisted column', () => {
    expect(bucketSql('size')).toMatch(/WHERE cb\.size_bytes IS NOT NULL/);
    expect(bucketSql('gas')).toMatch(/cb\.gas_used IS NOT NULL/);
    expect(bucketSql('txs')).toMatch(/width_bucket\(cb\.tx_count::numeric, \$4::numeric\[\]\)/);
  });
});

describe('propagationBuckets', () => {
  it('zero-fills empty buckets, rounds percentiles and passes limits + edges', async () => {
    const q = vi.fn().mockResolvedValue({
      rows: [{ bucket: 2, blocks: 7, samples: 20, p50_ms: 120.4, p95_ms: 480.6 }],
    });
    const out = await propagationBuckets(q, 'size', 50, 100, 200);
    expect(q.mock.calls[0]![1]).toEqual([50, 100, 200, '{0,2048,10240,25600,102400}']);
    expect(out).toHaveLength(5);
    expect(out[0]).toMatchObject({ blocks: 0, samples: 0, p50Ms: null, p95Ms: null });
    expect(out[1]).toMatchObject({ label: '2 KiB - 10 KiB', blocks: 7, samples: 20, p50Ms: 120, p95Ms: 481 });
  });
});

describe('blockSizeBytes (indexer)', () => {
  it('parses the hex size field and rejects junk', () => {
    expect(blockSizeBytes('0x400')).toBe(1024);
    expect(blockSizeBytes(undefined)).toBeNull();
    expect(blockSizeBytes('nope')).toBeNull();
  });
});

describe('GET /api/v1/network/propagation?by=', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockReset();
  });

  it('returns 400 for an invalid by value without querying', async () => {
    const res = await GET(createMockRequest('GET', '/api/v1/network/propagation?by=weight'));
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('adds buckets, passing the blocks and nodes limits', async () => {
    mockQuery
      .mockResolvedValueOnce([{ node_id: 'n1', name: 'a', block_number: '100', propagation_ms: 200 }])
      .mockResolvedValueOnce([{ bucket: 1, blocks: 1, samples: 1, p50_ms: 200, p95_ms: 200 }]);
    const res = await GET(createMockRequest('GET', '/api/v1/network/propagation?by=size&blocks=100&nodes=200'));
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data.by).toBe('size');
    expect(json.data.bucketsReady).toBe(true);
    expect(json.data.buckets[0]).toMatchObject({ blocks: 1, p50Ms: 200 });
    expect(mockQuery.mock.calls[1]![1]).toEqual([50, 100, 200, '{0,2048,10240,25600,102400}']);
  });

  it('rejects blocks beyond MAX_BLOCKS even with by', async () => {
    const res = await GET(createMockRequest('GET', '/api/v1/network/propagation?by=txs&blocks=101'));
    expect(res.status).toBe(400);
  });

  it('degrades when size_bytes (migration 281) is missing', async () => {
    mockQuery
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error('column cb.size_bytes does not exist'));
    const res = await GET(createMockRequest('GET', '/api/v1/network/propagation?by=size'));
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data.bucketsReady).toBe(false);
    expect(json.data.buckets).toEqual([]);
  });

  it('omits bucket fields without by (backward compatible)', async () => {
    mockQuery.mockResolvedValueOnce([]);
    const json = await (await GET(createMockRequest('GET', '/api/v1/network/propagation'))).json();
    expect(json.data.buckets).toBeUndefined();
  });
});

describe('migration 281', () => {
  const dir = path.resolve(__dirname, '../../migrations');
  it('adds a nullable column idempotently and reverses', () => {
    const up = readFileSync(path.join(dir, '281_chain_blocks_size_bytes.up.sql'), 'utf8');
    const down = readFileSync(path.join(dir, '281_chain_blocks_size_bytes.down.sql'), 'utf8');
    expect(up).toMatch(/ADD COLUMN IF NOT EXISTS size_bytes INTEGER;/);
    expect(down).toMatch(/DROP COLUMN IF EXISTS size_bytes/);
  });
});
