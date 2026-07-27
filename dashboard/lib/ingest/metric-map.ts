/**
 * lib/ingest/metric-map.ts — curated XDC metric schema (#634)
 *
 * Maps client-native metric names (XDC/geth-fork `/debug/metrics/prometheus`,
 * Besu OTLP exporter, ethereum-metrics-exporter via an OTel collector) onto
 * the internal `skynet.node_metrics` columns.
 *
 * Cardinality control is non-negotiable: ONLY the names in METRIC_MAP below
 * are ever stored. Everything else is dropped, with a bounded sample of the
 * dropped names logged per batch — unknown metrics are never stored raw.
 */

import { logger } from '@/lib/logger';

/** One flattened metric sample from either OTLP or Prometheus remote-write. */
export interface IngestSample {
  /** Client-native metric name (prom `__name__` / OTLP metric.name). */
  name: string;
  value: number;
  /** Sample time in ms since epoch, or null when the source carried none. */
  timeMs: number | null;
}

/** Subset of skynet.node_metrics columns writable via metrics ingestion. */
export interface MappedNodeMetrics {
  blockHeight: number | null;
  peerCount: number | null;
  txPoolPending: number | null;
  txPoolQueued: number | null;
  isSyncing: boolean | null;
  syncPercent: number | null;
  collectedAt: Date;
}

/**
 * Curated mapping. Keys are exact client-native metric names (after the
 * exporter's own sanitisation, e.g. geth `chain/head/block` →
 * `chain_head_block`); values are the internal field they feed.
 *
 * `network_height` is virtual: it is not stored directly but used with
 * `block_height` to derive `is_syncing` / `sync_percent`.
 */
export const METRIC_MAP: Record<string, string> = {
  // XDC/geth-fork (/debug/metrics/prometheus) & Besu OTLP
  chain_head_block: 'block_height',
  blockchain_chain_head_block: 'block_height', // some collectors prefix the namespace
  chain_head_header: 'network_height',
  p2p_peers: 'peer_count',
  txpool_pending: 'tx_pool_pending',
  txpool_pending_transactions: 'tx_pool_pending',
  txpool_queued: 'tx_pool_queued',
  txpool_queued_transactions: 'tx_pool_queued',
};

/** Hard cap on samples processed per request (cardinality control). */
export const DEFAULT_MAX_SAMPLES_PER_BATCH = 5000;

/** How many unknown metric names are logged per batch (rest are counted). */
export const MAX_LOGGED_DROPPED_NAMES = 10;

export function getMaxSamplesPerBatch(
  env: Record<string, string | undefined> = process.env
): number {
  const n = parseInt(env.METRICS_INGEST_MAX_SAMPLES_PER_BATCH ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_SAMPLES_PER_BATCH;
}

export interface MapResult {
  mapped: MappedNodeMetrics;
  /** number of samples that matched the curated map */
  mappedCount: number;
  /** number of samples dropped because their name is not in the map */
  droppedCount: number;
}

/**
 * Fold a batch of samples into one node_metrics row. The latest sample per
 * mapped field wins. Unknown names are dropped (never stored raw); a bounded
 * sample of dropped names is logged once per batch.
 */
export function mapSamples(samples: IngestSample[], source: string): MapResult {
  let blockHeight: number | null = null;
  let networkHeight: number | null = null;
  let peerCount: number | null = null;
  let txPoolPending: number | null = null;
  let txPoolQueued: number | null = null;
  let latestMs: number | null = null;
  let mappedCount = 0;
  let droppedCount = 0;
  const droppedNames: string[] = [];

  const consider = (s: IngestSample) => {
    if (s.timeMs != null && (latestMs == null || s.timeMs > latestMs)) latestMs = s.timeMs;
  };

  for (const s of samples) {
    if (!Number.isFinite(s.value)) {
      droppedCount += 1;
      continue;
    }
    const field = METRIC_MAP[s.name];
    if (!field) {
      droppedCount += 1;
      if (droppedNames.length < MAX_LOGGED_DROPPED_NAMES && !droppedNames.includes(s.name)) {
        droppedNames.push(s.name);
      }
      continue;
    }
    mappedCount += 1;
    consider(s);
    switch (field) {
      case 'block_height':
        blockHeight = Math.trunc(s.value);
        break;
      case 'network_height':
        networkHeight = Math.trunc(s.value);
        break;
      case 'peer_count':
        peerCount = Math.trunc(s.value);
        break;
      case 'tx_pool_pending':
        txPoolPending = Math.trunc(s.value);
        break;
      case 'tx_pool_queued':
        txPoolQueued = Math.trunc(s.value);
        break;
    }
  }

  if (droppedCount > 0) {
    logger.warn('[MetricMap] Dropped unmapped metrics', {
      source,
      droppedCount,
      sampleNames: droppedNames,
    });
  }

  // Derive sync state from head block vs head header height.
  let isSyncing: boolean | null = null;
  let syncPercent: number | null = null;
  if (blockHeight != null && networkHeight != null && networkHeight > 0) {
    syncPercent = Math.min(100, (blockHeight / networkHeight) * 100);
    isSyncing = blockHeight < networkHeight;
  }

  return {
    mapped: {
      blockHeight,
      peerCount,
      txPoolPending,
      txPoolQueued,
      isSyncing,
      syncPercent,
      collectedAt: latestMs != null ? new Date(latestMs) : new Date(),
    },
    mappedCount,
    droppedCount,
  };
}
