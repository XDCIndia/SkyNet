/**
 * Penalty / Slashing Radar (Issue #471)
 *
 * Tracks XDPoS penalty transitions from chain-observable data only:
 * XDC v2 reports the currently-penalized masternode set via
 * XDPoS_getMasternodesByNumber (see lib/masternode.ts, epoch = 900 blocks,
 * quorum 73/108). Diffing that set between observations yields penalty
 * events, persisted in skynet.penalty_events (migration 105).
 *
 * Known gap: per-slot missed-seal attribution is not exposed by the public
 * RPC helpers available today; that granularity requires the agent-side
 * `epochDuty` heartbeat feed described in the parent issue and is not
 * implemented here.
 */

import { queryAll } from './db';
import { logger } from './logger';
import { fetchMasternodeData } from './masternode';

export type PenaltyEventType = 'penalized' | 'released';

export interface PenaltyEvent {
  address: string; // 0x-prefixed lowercase
  epoch: number;
  blockNumber: number | null;
  eventType: PenaltyEventType;
  detectedAt?: string;
}

export interface PenaltyEventFilters {
  limit?: number;
  offset?: number;
  address?: string; // exact 0x/xdc address (case-insensitive)
  eventType?: PenaltyEventType;
  sinceEpoch?: number;
}

/** Normalize a 0x/xdc address to lowercase 0x-prefixed form. */
export function normalizeAddress(address: string): string {
  return address.toLowerCase().replace(/^xdc/, '0x');
}

/**
 * Pure diff between two penalized-set observations. Case-insensitive and
 * tolerant of duplicate input entries. Addresses present in `current` but
 * not `previous` produce 'penalized' events; the reverse produce 'released'.
 */
export function diffPenaltySets(
  previous: string[],
  current: string[],
  epoch: number,
  blockNumber: number | null,
): PenaltyEvent[] {
  const prevSet = new Set(previous.map(normalizeAddress));
  const currSet = new Set(current.map(normalizeAddress));
  const events: PenaltyEvent[] = [];

  for (const address of currSet) {
    if (!prevSet.has(address)) {
      events.push({ address, epoch, blockNumber, eventType: 'penalized' });
    }
  }
  for (const address of prevSet) {
    if (!currSet.has(address)) {
      events.push({ address, epoch, blockNumber, eventType: 'released' });
    }
  }

  return events.sort((a, b) => a.address.localeCompare(b.address));
}

/**
 * Reconstruct the penalized set as of the latest recorded events: for each
 * address, its most recent event wins; those whose latest event is
 * 'penalized' are currently penalized.
 */
export async function getRecordedPenalizedSet(): Promise<Set<string>> {
  const rows = await queryAll<{ address: string; event_type: string }>(`
    SELECT DISTINCT ON (address) address, event_type
    FROM skynet.penalty_events
    ORDER BY address, epoch DESC, id DESC
  `);
  return new Set(
    rows.filter((r) => r.event_type === 'penalized').map((r) => normalizeAddress(r.address)),
  );
}

/** Persist penalty events; idempotent via the (address, epoch, event_type) unique key. */
export async function recordPenaltyEvents(events: PenaltyEvent[]): Promise<number> {
  let inserted = 0;
  for (const event of events) {
    const rows = await queryAll<{ id: string }>(
      `INSERT INTO skynet.penalty_events (address, epoch, block_number, event_type)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT ON CONSTRAINT penalty_events_unique DO NOTHING
       RETURNING id`,
      [event.address, event.epoch, event.blockNumber, event.eventType],
    );
    inserted += rows.length;
  }
  return inserted;
}

export interface ChainSyncResult {
  epoch: number;
  blockNumber: number;
  penalizedNow: string[];
  newEvents: PenaltyEvent[];
  /** false when DB persistence was unavailable (e.g. migration 105 not applied) */
  persisted: boolean;
}

/**
 * Fetch the live penalized set from chain and record any transitions.
 * Throws when the RPC is unreachable — callers must treat this as
 * best-effort and degrade gracefully. DB failures (e.g. migration 105 not
 * applied yet) are tolerated: chain data is still returned with
 * `persisted: false`.
 */
export async function syncPenaltiesFromChain(network?: string): Promise<ChainSyncResult> {
  const data = await fetchMasternodeData(undefined, network);
  const current = data.penalized.map((p) => normalizeAddress(p.address));

  try {
    const previous = await getRecordedPenalizedSet();
    const newEvents = diffPenaltySets([...previous], current, data.epoch, data.blockNumber);

    if (newEvents.length > 0) {
      const inserted = await recordPenaltyEvents(newEvents);
      logger.info('[PenaltyRadar] Recorded penalty transitions', {
        epoch: data.epoch,
        detected: newEvents.length,
        inserted,
      });
    }

    return {
      epoch: data.epoch,
      blockNumber: data.blockNumber,
      penalizedNow: current,
      newEvents,
      persisted: true,
    };
  } catch (error) {
    logger.warn('[PenaltyRadar] Persistence unavailable, serving chain-only data', {
      error: (error as Error).message,
    });
    return {
      epoch: data.epoch,
      blockNumber: data.blockNumber,
      penalizedNow: current,
      newEvents: [],
      persisted: false,
    };
  }
}

interface PenaltyEventRow {
  id: string;
  address: string;
  epoch: number;
  block_number: string | null;
  event_type: PenaltyEventType;
  detected_at: string;
}

function isUndefinedTableError(error: unknown): boolean {
  return (error as { code?: string })?.code === '42P01';
}

/**
 * List recorded penalty events, newest first. Returns null when the
 * penalty_events table has not been migrated yet, so callers can answer
 * with a graceful "persistence unavailable" payload instead of a 500.
 */
export async function listPenaltyEvents(
  filters: PenaltyEventFilters = {},
): Promise<{ events: PenaltyEvent[]; total: number } | null> {
  const limit = Math.min(Math.max(filters.limit ?? 20, 1), 100);
  const offset = Math.max(filters.offset ?? 0, 0);

  const where: string[] = [];
  const params: unknown[] = [];
  if (filters.address) {
    params.push(normalizeAddress(filters.address));
    where.push(`address = $${params.length}`);
  }
  if (filters.eventType) {
    params.push(filters.eventType);
    where.push(`event_type = $${params.length}`);
  }
  if (filters.sinceEpoch != null) {
    params.push(filters.sinceEpoch);
    where.push(`epoch >= $${params.length}`);
  }
  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  try {
    const rows = await queryAll<PenaltyEventRow & { total_count: string }>(
      `SELECT id, address, epoch, block_number, event_type, detected_at,
              COUNT(*) OVER () AS total_count
       FROM skynet.penalty_events
       ${whereClause}
       ORDER BY epoch DESC, id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );

    return {
      events: rows.map((r) => ({
        address: r.address,
        epoch: r.epoch,
        blockNumber: r.block_number != null ? Number(r.block_number) : null,
        eventType: r.event_type,
        detectedAt: r.detected_at,
      })),
      total: rows.length > 0 ? Number(rows[0]?.total_count ?? 0) : 0,
    };
  } catch (error) {
    if (isUndefinedTableError(error)) return null;
    throw error;
  }
}

export interface PenaltySummary {
  penalizedLast24h: number;
  releasedLast24h: number;
  distinctPenalizedLast24h: number;
}

/** 24h event counters; null when the table is not migrated yet. */
export async function summarizePenaltyEvents(): Promise<PenaltySummary | null> {
  try {
    const rows = await queryAll<{
      penalized_last_24h: string;
      released_last_24h: string;
      distinct_penalized_last_24h: string;
    }>(`
      SELECT
        COUNT(*) FILTER (WHERE event_type = 'penalized') AS penalized_last_24h,
        COUNT(*) FILTER (WHERE event_type = 'released')  AS released_last_24h,
        COUNT(DISTINCT address) FILTER (WHERE event_type = 'penalized') AS distinct_penalized_last_24h
      FROM skynet.penalty_events
      WHERE detected_at >= NOW() - INTERVAL '24 hours'
    `);
    const row = rows[0];
    return {
      penalizedLast24h: Number(row?.penalized_last_24h ?? 0),
      releasedLast24h: Number(row?.released_last_24h ?? 0),
      distinctPenalizedLast24h: Number(row?.distinct_penalized_last_24h ?? 0),
    };
  } catch (error) {
    if (isUndefinedTableError(error)) return null;
    throw error;
  }
}
