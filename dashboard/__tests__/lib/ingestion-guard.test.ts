/**
 * Unit tests for lib/ingestion-guard.ts (#732)
 *
 * Covers key fingerprinting/derivation, the per-key samples/sec and
 * active-series quotas (including per-key isolation), usage snapshots, and
 * the durable idempotency record (mocked DB).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  fingerprintApiKey,
  deriveIdempotencyKey,
  resolveIdempotencyKey,
  getIngestionLimits,
  checkIngestionQuota,
  recordIngestDuplicate,
  getIngestionUsage,
  recordIdempotencyKey,
  resetIngestionGuards,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  DEFAULT_MAX_SAMPLES_PER_SEC,
  DEFAULT_MAX_ACTIVE_SERIES,
  type IngestionLimits,
} from '@/lib/ingestion-guard';
import { mockQuery } from '@/lib/test-utils';

const LIMITS: IngestionLimits = {
  maxSamplesPerSec: 10,
  maxActiveSeries: 3,
  seriesWindowSeconds: 300,
  dedupWindowSeconds: 10,
};

const PARTS = {
  nodeId: 'node-1',
  clientType: 'gp5' as const,
  blockHeight: 100,
  blockHash: '0xabc',
  timestamp: new Date('2026-07-26T12:00:05Z'),
};

beforeEach(() => {
  vi.clearAllMocks();
  resetIngestionGuards();
});

describe('fingerprintApiKey', () => {
  it('is stable, truncated, and key-specific', () => {
    const a1 = fingerprintApiKey('key-a');
    const a2 = fingerprintApiKey('key-a');
    const b = fingerprintApiKey('key-b');
    expect(a1).toBe(a2);
    expect(a1).toMatch(/^[0-9a-f]{16}$/);
    expect(a1).not.toBe(b);
    expect(a1).not.toContain('key-a');
  });
});

describe('deriveIdempotencyKey', () => {
  it('is stable for identical parts', () => {
    expect(deriveIdempotencyKey(PARTS, 10)).toBe(deriveIdempotencyKey(PARTS, 10));
  });

  it('collapses deliveries inside the same time window (retry/dual-write)', () => {
    const a = deriveIdempotencyKey(PARTS, 10); // t=05s
    const b = deriveIdempotencyKey({ ...PARTS, timestamp: new Date('2026-07-26T12:00:09Z') }, 10);
    expect(a).toBe(b);
  });

  it('distinguishes later windows, new blocks, and other nodes', () => {
    const base = deriveIdempotencyKey(PARTS, 10);
    expect(deriveIdempotencyKey({ ...PARTS, timestamp: new Date('2026-07-26T12:00:15Z') }, 10)).not.toBe(base);
    expect(deriveIdempotencyKey({ ...PARTS, blockHeight: 101 }, 10)).not.toBe(base);
    expect(deriveIdempotencyKey({ ...PARTS, nodeId: 'node-2' }, 10)).not.toBe(base);
  });
});

describe('resolveIdempotencyKey', () => {
  it('prefers a client-supplied key', () => {
    const r = resolveIdempotencyKey('retry-123', PARTS, 10);
    expect(r).toEqual({ key: 'c_retry-123', source: 'client' });
  });

  it('derives a key when the client key is absent, blank, or oversized', () => {
    expect(resolveIdempotencyKey(null, PARTS, 10).source).toBe('derived');
    expect(resolveIdempotencyKey('   ', PARTS, 10).source).toBe('derived');
    expect(resolveIdempotencyKey('x'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1), PARTS, 10).source).toBe('derived');
    expect(resolveIdempotencyKey(null, PARTS, 10).key).toMatch(/^d_[0-9a-f]{32}$/);
  });

  it('accepts a client key at exactly the length cap', () => {
    expect(resolveIdempotencyKey('x'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH), PARTS, 10).source).toBe('client');
  });
});

describe('getIngestionLimits', () => {
  it('returns defaults when env is unset', () => {
    const limits = getIngestionLimits({});
    expect(limits.maxSamplesPerSec).toBe(DEFAULT_MAX_SAMPLES_PER_SEC);
    expect(limits.maxActiveSeries).toBe(DEFAULT_MAX_ACTIVE_SERIES);
  });

  it('honours env overrides and rejects garbage', () => {
    expect(getIngestionLimits({ INGEST_MAX_SAMPLES_PER_SEC: '25' }).maxSamplesPerSec).toBe(25);
    expect(getIngestionLimits({ INGEST_MAX_ACTIVE_SERIES: '0' }).maxActiveSeries).toBe(DEFAULT_MAX_ACTIVE_SERIES);
    expect(getIngestionLimits({ INGEST_MAX_ACTIVE_SERIES: 'abc' }).maxActiveSeries).toBe(DEFAULT_MAX_ACTIVE_SERIES);
  });
});

describe('checkIngestionQuota — samples/sec', () => {
  // burst = 2× rate → rate 2/s allows 4 immediate samples before rejecting
  const perSec: IngestionLimits = { ...LIMITS, maxSamplesPerSec: 2 };

  it('allows the burst, then rejects with samples_per_sec', () => {
    const t0 = 1_000_000;
    for (let i = 0; i < 4; i++) {
      expect(checkIngestionQuota('k1', 'node-1', t0, perSec).ok).toBe(true);
    }
    const fifth = checkIngestionQuota('k1', 'node-1', t0, perSec);
    expect(fifth.ok).toBe(false);
    expect(fifth.reason).toBe('samples_per_sec');
    expect(fifth.limit).toBe(2);
  });

  it('recovers after the refill interval', () => {
    const t0 = 1_000_000;
    for (let i = 0; i < 4; i++) checkIngestionQuota('k1', 'node-1', t0, perSec);
    expect(checkIngestionQuota('k1', 'node-1', t0, perSec).ok).toBe(false);
    // 1s later → 2 tokens refilled at 2/s
    expect(checkIngestionQuota('k1', 'node-1', t0 + 1000, perSec).ok).toBe(true);
    expect(checkIngestionQuota('k1', 'node-1', t0 + 1000, perSec).ok).toBe(true);
    expect(checkIngestionQuota('k1', 'node-1', t0 + 1000, perSec).ok).toBe(false);
  });

  it('does not affect other API keys (per-tenant isolation)', () => {
    const t0 = 1_000_000;
    for (let i = 0; i < 4; i++) checkIngestionQuota('k1', 'node-1', t0, perSec);
    expect(checkIngestionQuota('k1', 'node-1', t0, perSec).ok).toBe(false);
    expect(checkIngestionQuota('k2', 'node-1', t0, perSec).ok).toBe(true);
  });
});

describe('checkIngestionQuota — active series', () => {
  const seriesLim: IngestionLimits = { ...LIMITS, maxSamplesPerSec: 1000, maxActiveSeries: 2 };

  it('rejects a new series beyond the cap while existing series still pass', () => {
    const t0 = 1_000_000;
    expect(checkIngestionQuota('k1', 'node-1', t0, seriesLim).ok).toBe(true);
    expect(checkIngestionQuota('k1', 'node-2', t0, seriesLim).ok).toBe(true);
    const third = checkIngestionQuota('k1', 'node-3', t0, seriesLim);
    expect(third.ok).toBe(false);
    expect(third.reason).toBe('active_series');
    expect(third.limit).toBe(2);
    expect(third.current).toBe(2);
    // an already-active series is not a new series
    expect(checkIngestionQuota('k1', 'node-1', t0, seriesLim).ok).toBe(true);
  });

  it('frees series slots after the window expires', () => {
    const t0 = 1_000_000;
    const narrow: IngestionLimits = { ...seriesLim, seriesWindowSeconds: 60 };
    checkIngestionQuota('k1', 'node-1', t0, narrow);
    checkIngestionQuota('k1', 'node-2', t0, narrow);
    expect(checkIngestionQuota('k1', 'node-3', t0, narrow).ok).toBe(false);
    // 61s later both old series have expired
    expect(checkIngestionQuota('k1', 'node-3', t0 + 61_000, narrow).ok).toBe(true);
  });
});

describe('usage visibility', () => {
  it('tracks accepted/rejected/duplicates per key', () => {
    const t0 = 1_000_000;
    const perSec: IngestionLimits = { ...LIMITS, maxSamplesPerSec: 1 }; // burst = 2
    checkIngestionQuota('k1', 'node-1', t0, perSec); // accepted
    checkIngestionQuota('k1', 'node-1', t0, perSec); // accepted (burst)
    checkIngestionQuota('k1', 'node-1', t0, perSec); // rejected (rate)
    checkIngestionQuota('k2', 'node-9', t0, perSec); // accepted
    recordIngestDuplicate('k1');

    const k1 = getIngestionUsage('k1', t0, perSec)[0]!;
    expect(k1.acceptedTotal).toBe(2);
    expect(k1.rejectedTotal).toBe(1);
    expect(k1.duplicatesTotal).toBe(1);
    expect(k1.activeSeries).toBe(1);

    const all = getIngestionUsage(undefined, t0, perSec);
    expect(all.map((u) => u.keyFingerprint).sort()).toEqual(['k1', 'k2']);
  });

  it('returns an empty list for an unknown fingerprint', () => {
    expect(getIngestionUsage('never-seen')).toEqual([]);
  });
});

describe('recordIdempotencyKey (durable dedup)', () => {
  it('returns true on first delivery (row inserted)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ idempotency_key: 'k' }], rowCount: 1 });
    await expect(recordIdempotencyKey('k', 'fp', 'node-1')).resolves.toBe(true);
    const [sql, params] = mockQuery.mock.calls[0] as [string, string[]];
    expect(sql).toContain('ON CONFLICT (idempotency_key) DO NOTHING');
    expect(params).toEqual(['k', 'fp', 'node-1']);
  });

  it('returns false on a repeat delivery and bumps duplicate counters', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // conflict → duplicate
      .mockResolvedValueOnce({ rows: [], rowCount: 1 }); // delivery_count UPDATE
    await expect(recordIdempotencyKey('k', 'fp', 'node-1')).resolves.toBe(false);
    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(mockQuery.mock.calls[1][0]).toContain('delivery_count = delivery_count + 1');
  });

  it('fails open when the idempotency store is unavailable', async () => {
    mockQuery.mockRejectedValueOnce(new Error('relation "skynet.ingestion_idempotency" does not exist'));
    await expect(recordIdempotencyKey('k', 'fp', 'node-1')).resolves.toBe(true);
  });
});
