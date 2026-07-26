/**
 * Duplicate-Signing / Equivocation Detection (Issue #736)
 *
 * Detects the XDPoS safety violation of one masternode sealing two different
 * blocks at the same height. Fleet nodes each report
 * block_height / block_hash / block_producer / round_number into
 * skynet.node_metrics (migrations 003, 004) — when two reports at the same
 * height attribute different hashes to the same producer, that producer
 * equivocated.
 *
 * Detected events are persisted to skynet.equivocation_events (migration 145)
 * with an idempotent upsert, and every newly recorded event emits a critical
 * alert carrying both conflicting hashes via the single delivery stage
 * (lib/alert-delivery.ts, #498). The masternode detail page surfaces the
 * recorded events through /api/v1/masternodes/equivocations.
 *
 * Caveat: producer attribution comes from node-reported metrics, so a node
 * that mis-attributes a block's sealer could yield a false positive. Events
 * are evidence records, not automated slashing.
 */

import { queryAll } from '@/lib/db';
import { logger } from '@/lib/logger';
import { normalizeAddress, toXdcAddress } from '@/lib/sealing-accountability';

// ──────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────

/** One node-reported block observation (from skynet.node_metrics). */
export interface BlockObservation {
  blockNumber: number;
  /** Sealer attributed by the reporting node, lowercase 0x form. */
  producer: string | null;
  blockHash: string | null;
  roundNumber: number | null;
  observedAt: string | null;
}

export interface EquivocationEvent {
  /** Equivocating masternode, lowercase 0x form. */
  masternode: string;
  xdcAddress: string;
  blockNumber: number;
  roundNumber: number | null;
  /** First conflicting hash (pair stored in sorted order). */
  blockHashA: string;
  /** Second conflicting hash. */
  blockHashB: string;
  severity: 'critical';
  detectedAt?: string;
}

export interface EquivocationFilters {
  limit?: number;
  offset?: number;
  /** Exact 0x/xdc address (case-insensitive). */
  address?: string;
  sinceBlock?: number;
}

// ──────────────────────────────────────────────────────────────
// Pure computation (unit-tested without IO)
// ──────────────────────────────────────────────────────────────

/**
 * Group observations by (block height, producer) and flag every group that
 * reports more than one distinct block hash — the producer signed two
 * different blocks at the same height. One event per conflicting group, with
 * the hash pair stored in sorted order so the same equivocation always maps
 * to the same persisted row. Same-hash duplicates (normal multi-node
 * reporting) and producer-less observations are ignored.
 */
export function detectEquivocations(observations: BlockObservation[]): EquivocationEvent[] {
  const groups = new Map<string, { blockNumber: number; producer: string; hashes: Set<string>; rounds: Set<number> }>();

  for (const obs of observations) {
    if (!Number.isFinite(obs.blockNumber) || !obs.producer || !obs.blockHash) continue;
    const producer = normalizeAddress(obs.producer);
    const hash = obs.blockHash.toLowerCase();
    if (!producer || !hash) continue;

    const key = `${obs.blockNumber}:${producer}`;
    let group = groups.get(key);
    if (!group) {
      group = { blockNumber: obs.blockNumber, producer, hashes: new Set(), rounds: new Set() };
      groups.set(key, group);
    }
    group.hashes.add(hash);
    if (obs.roundNumber != null && Number.isFinite(obs.roundNumber)) {
      group.rounds.add(obs.roundNumber);
    }
  }

  const events: EquivocationEvent[] = [];
  for (const group of groups.values()) {
    if (group.hashes.size < 2) continue;
    const hashes = [...group.hashes].sort();
    const rounds = [...group.rounds].sort((a, b) => a - b);
    events.push({
      masternode: group.producer,
      xdcAddress: toXdcAddress(group.producer),
      blockNumber: group.blockNumber,
      roundNumber: rounds.length > 0 ? rounds[0]! : null,
      blockHashA: hashes[0]!,
      blockHashB: hashes[1]!,
      severity: 'critical',
    });
  }

  // Deterministic ordering: lowest height first, then masternode.
  return events.sort((a, b) => a.blockNumber - b.blockNumber || a.masternode.localeCompare(b.masternode));
}

// ──────────────────────────────────────────────────────────────
// IO: scan node_metrics, persist events, alert on new ones
// ──────────────────────────────────────────────────────────────

interface EquivocationRow {
  id: string;
  masternode: string;
  block_number: string;
  round_number: number | null;
  block_hash_a: string;
  block_hash_b: string;
  detected_at: string;
}

function isUndefinedTableError(error: unknown): boolean {
  return (error as { code?: string })?.code === '42P01';
}

/**
 * Load block observations from skynet.node_metrics over the trailing
 * `windowHours`. Every fleet node reports the blocks it imports, so a single
 * height normally appears many times with one hash and one producer;
 * equivocations surface as the same height+producer with diverging hashes.
 */
export async function fetchBlockObservations(windowHours = 24): Promise<BlockObservation[]> {
  const rows = await queryAll(
    `SELECT block_height,
            LOWER(block_producer) AS producer,
            LOWER(block_hash)     AS block_hash,
            MIN(round_number)     AS round_number,
            MAX(collected_at)     AS observed_at
     FROM skynet.node_metrics
     WHERE block_height IS NOT NULL
       AND block_producer IS NOT NULL
       AND block_hash IS NOT NULL
       AND collected_at >= NOW() - make_interval(hours => $1)
     GROUP BY block_height, LOWER(block_producer), LOWER(block_hash)`,
    [windowHours],
  );

  return rows
    .map((r: any) => ({
      blockNumber: parseInt(r.block_height, 10),
      producer: normalizeAddress(r.producer),
      blockHash: r.block_hash ?? null,
      roundNumber: r.round_number != null ? Number(r.round_number) : null,
      observedAt: r.observed_at ? new Date(r.observed_at).toISOString() : null,
    }))
    .filter((o: BlockObservation) => Number.isFinite(o.blockNumber));
}

/**
 * Persist equivocation events; idempotent via the
 * (masternode, block_number, block_hash_a, block_hash_b) unique key.
 * Returns only the events that were newly inserted.
 */
export async function recordEquivocations(
  events: EquivocationEvent[],
): Promise<EquivocationEvent[]> {
  const inserted: EquivocationEvent[] = [];
  for (const event of events) {
    const rows = await queryAll<{ id: string }>(
      `INSERT INTO skynet.equivocation_events
         (masternode, block_number, round_number, block_hash_a, block_hash_b, severity)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT ON CONSTRAINT equivocation_events_unique DO NOTHING
       RETURNING id`,
      [
        event.masternode,
        event.blockNumber,
        event.roundNumber,
        event.blockHashA,
        event.blockHashB,
        event.severity,
      ],
    );
    if (rows.length > 0) inserted.push(event);
  }
  return inserted;
}

/**
 * Emit a critical alert for one newly detected equivocation, carrying both
 * conflicting block hashes. Integrates with the single delivery stage (#498)
 * exactly like the divergence detector does.
 */
async function sendEquivocationAlert(event: EquivocationEvent): Promise<void> {
  const description =
    `Masternode ${event.xdcAddress} (${event.masternode}) signed two different blocks ` +
    `at height ${event.blockNumber}${event.roundNumber != null ? ` (round ${event.roundNumber})` : ''}: ` +
    `${event.blockHashA} and ${event.blockHashB}. Duplicate-signing is an XDPoS safety violation.`;

  try {
    const { deliverAlert } = await import('./alert-delivery');
    await deliverAlert({
      id: event.blockNumber,
      node_id: '',
      type: 'masternode_equivocation',
      severity: 'critical',
      title: `Equivocation: ${event.xdcAddress} double-signed block #${event.blockNumber}`,
      description,
      detected_at: new Date().toISOString(),
      status: 'active',
    });
  } catch (error) {
    logger.error('[Equivocation] Failed to deliver alert', {
      message: (error as Error)?.message,
    });
  }
}

export interface EquivocationScanResult {
  scannedObservations: number;
  detected: EquivocationEvent[];
  /** Subset of `detected` that was newly persisted (and alerted). */
  newEvents: EquivocationEvent[];
  /** false when persistence was unavailable (e.g. migration 145 not applied). */
  persisted: boolean;
}

/**
 * Scan recent node_metrics for equivocations, persist new ones and emit a
 * critical alert for each. DB failures (e.g. migration 145 not applied yet)
 * are tolerated: detections are still returned with `persisted: false` and
 * no alerts are emitted (they would re-fire on every scan).
 */
export async function scanEquivocations(windowHours = 24): Promise<EquivocationScanResult> {
  const observations = await fetchBlockObservations(windowHours);
  const detected = detectEquivocations(observations);

  if (detected.length === 0) {
    return { scannedObservations: observations.length, detected, newEvents: [], persisted: true };
  }

  try {
    const newEvents = await recordEquivocations(detected);
    for (const event of newEvents) {
      logger.warn('[Equivocation] Duplicate-signing detected', {
        masternode: event.masternode,
        blockNumber: event.blockNumber,
        blockHashA: event.blockHashA,
        blockHashB: event.blockHashB,
      });
      await sendEquivocationAlert(event);
    }
    return { scannedObservations: observations.length, detected, newEvents, persisted: true };
  } catch (error) {
    logger.warn('[Equivocation] Persistence unavailable, serving scan-only data', {
      message: (error as Error)?.message,
    });
    return { scannedObservations: observations.length, detected, newEvents: [], persisted: false };
  }
}

/**
 * List recorded equivocation events, newest first. Returns null when the
 * equivocation_events table has not been migrated yet, so callers can answer
 * with a graceful "persistence unavailable" payload instead of a 500.
 */
export async function listEquivocations(
  filters: EquivocationFilters = {},
): Promise<{ events: EquivocationEvent[]; total: number } | null> {
  const limit = Math.min(Math.max(filters.limit ?? 20, 1), 100);
  const offset = Math.max(filters.offset ?? 0, 0);

  const where: string[] = [];
  const params: unknown[] = [];
  if (filters.address) {
    params.push(normalizeAddress(filters.address));
    where.push(`masternode = $${params.length}`);
  }
  if (filters.sinceBlock != null) {
    params.push(filters.sinceBlock);
    where.push(`block_number >= $${params.length}`);
  }
  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  try {
    const rows = await queryAll<EquivocationRow & { total_count: string }>(
      `SELECT id, masternode, block_number, round_number, block_hash_a, block_hash_b,
              detected_at, COUNT(*) OVER () AS total_count
       FROM skynet.equivocation_events
       ${whereClause}
       ORDER BY block_number DESC, id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );

    return {
      events: rows.map((r) => ({
        masternode: r.masternode,
        xdcAddress: toXdcAddress(r.masternode),
        blockNumber: Number(r.block_number),
        roundNumber: r.round_number != null ? Number(r.round_number) : null,
        blockHashA: r.block_hash_a,
        blockHashB: r.block_hash_b,
        severity: 'critical' as const,
        detectedAt: r.detected_at,
      })),
      total: rows.length > 0 ? Number(rows[0]?.total_count ?? 0) : 0,
    };
  } catch (error) {
    if (isUndefinedTableError(error)) return null;
    throw error;
  }
}

export interface EquivocationSummary {
  eventsLast24h: number;
  distinctMasternodesLast24h: number;
  totalEvents: number;
}

/** Event counters; null when the table is not migrated yet. */
export async function summarizeEquivocations(): Promise<EquivocationSummary | null> {
  try {
    const rows = await queryAll<{
      events_last_24h: string;
      distinct_masternodes_last_24h: string;
      total_events: string;
    }>(`
      SELECT
        COUNT(*) FILTER (WHERE detected_at >= NOW() - INTERVAL '24 hours') AS events_last_24h,
        COUNT(DISTINCT masternode) FILTER (WHERE detected_at >= NOW() - INTERVAL '24 hours') AS distinct_masternodes_last_24h,
        COUNT(*) AS total_events
      FROM skynet.equivocation_events
    `);
    const row = rows[0];
    return {
      eventsLast24h: Number(row?.events_last_24h ?? 0),
      distinctMasternodesLast24h: Number(row?.distinct_masternodes_last_24h ?? 0),
      totalEvents: Number(row?.total_events ?? 0),
    };
  } catch (error) {
    if (isUndefinedTableError(error)) return null;
    throw error;
  }
}
