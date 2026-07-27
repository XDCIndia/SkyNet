import { describe, it, expect } from 'vitest';
import { mapSamples, METRIC_MAP, getMaxSamplesPerBatch } from '@/lib/ingest/metric-map';

describe('ingest/metric-map (#634)', () => {
  it('maps curated XDC/geth metric names onto node_metrics fields', () => {
    const { mapped, mappedCount, droppedCount } = mapSamples(
      [
        { name: 'chain_head_block', value: 900, timeMs: 1000 },
        { name: 'chain_head_header', value: 1000, timeMs: 1000 },
        { name: 'p2p_peers', value: 25, timeMs: 1000 },
        { name: 'txpool_pending', value: 12, timeMs: 1000 },
        { name: 'txpool_queued', value: 3, timeMs: 1000 },
      ],
      'otlp'
    );
    expect(mappedCount).toBe(5);
    expect(droppedCount).toBe(0);
    expect(mapped.blockHeight).toBe(900);
    expect(mapped.peerCount).toBe(25);
    expect(mapped.txPoolPending).toBe(12);
    expect(mapped.txPoolQueued).toBe(3);
    // derived sync state
    expect(mapped.syncPercent).toBeCloseTo(90);
    expect(mapped.isSyncing).toBe(true);
    expect(mapped.collectedAt.getTime()).toBe(1000);
  });

  it('reports fully-synced nodes as not syncing', () => {
    const { mapped } = mapSamples(
      [
        { name: 'chain_head_block', value: 1000, timeMs: null },
        { name: 'chain_head_header', value: 1000, timeMs: null },
      ],
      'otlp'
    );
    expect(mapped.syncPercent).toBe(100);
    expect(mapped.isSyncing).toBe(false);
  });

  it('drops unknown metrics — never stored raw', () => {
    const { mapped, mappedCount, droppedCount } = mapSamples(
      [
        { name: 'p2p_peers', value: 10, timeMs: null },
        { name: 'some_cardinality_bomb', value: 1, timeMs: null },
        { name: 'go_goroutines', value: 512, timeMs: null },
      ],
      'prom-remote-write'
    );
    expect(mappedCount).toBe(1);
    expect(droppedCount).toBe(2);
    expect(mapped.peerCount).toBe(10);
    expect(mapped.blockHeight).toBeNull();
  });

  it('drops non-finite values', () => {
    const { mappedCount, droppedCount } = mapSamples(
      [{ name: 'p2p_peers', value: NaN, timeMs: null }],
      'otlp'
    );
    expect(mappedCount).toBe(0);
    expect(droppedCount).toBe(1);
  });

  it('latest timestamp wins for collected_at', () => {
    const { mapped } = mapSamples(
      [
        { name: 'p2p_peers', value: 1, timeMs: 5000 },
        { name: 'chain_head_block', value: 7, timeMs: 9000 },
      ],
      'otlp'
    );
    expect(mapped.collectedAt.getTime()).toBe(9000);
  });

  it('exposes only the curated map (cardinality control)', () => {
    for (const name of Object.keys(METRIC_MAP)) {
      expect(name).toMatch(/^[a-z][a-z0-9_]*$/);
    }
  });

  it('batch cap is env-configurable with a safe default', () => {
    expect(getMaxSamplesPerBatch({})).toBe(5000);
    expect(getMaxSamplesPerBatch({ METRICS_INGEST_MAX_SAMPLES_PER_BATCH: '100' })).toBe(100);
    expect(getMaxSamplesPerBatch({ METRICS_INGEST_MAX_SAMPLES_PER_BATCH: '-5' })).toBe(5000);
  });
});
