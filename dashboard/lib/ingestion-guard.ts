/**
 * lib/ingestion-guard.ts — ingestion dedup + per-tenant quotas (#732)
 *
 * Two guards for the telemetry ingestion endpoints (POST /api/v2/telemetry/push):
 *
 * 1. Idempotency / dedup. Once #666 (store-and-forward buffering) and #634
 *    (remote-write) land, the same sample can arrive twice: client retries
 *    after a network timeout, or HA pairs dual-write. Each delivery carries
 *    an idempotency key — client-supplied via the `Idempotency-Key` header,
 *    or derived from sha256(node | client | block | time-window) when absent.
 *    Keys are recorded in skynet.ingestion_idempotency (migration 148) with
 *    INSERT … ON CONFLICT DO NOTHING; a conflict means the sample is already
 *    stored, so the caller gets a 200 acknowledgement with `duplicate: true`
 *    and nothing is written again. Durable (not in-memory) because retries
 *    must survive process restarts.
 *
 * 2. Per-API-key quotas. Each key is bucketed by a SHA-256 fingerprint of
 *    the bearer token (raw keys are never logged or stored in the guard).
 *    Two limits, both env-configurable:
 *      - samples/sec   (INGEST_MAX_SAMPLES_PER_SEC, default 10; burst 2×)
 *      - active series (INGEST_MAX_ACTIVE_SERIES, default 50) — distinct
 *        node series touched within a sliding window
 *        (INGEST_SERIES_WINDOW_SECONDS, default 300)
 *    A key over quota gets a 429 with a machine-readable code; other keys
 *    are unaffected (per-key state, no shared bucket).
 *
 * Existing clients that send no Idempotency-Key are unaffected: the derived
 * key only collapses deliveries that repeat the same node + block + hash
 * inside the same INGEST_DEDUP_WINDOW_SECONDS window (default 10s), which
 * is exactly the retry/dual-write shape — normal heartbeats arrive further
 * apart or carry a new block height.
 */

import crypto from 'crypto';
import { TokenBucket } from './token-bucket';
import { logger } from './logger';

// ── Configuration ────────────────────────────────────────────────────────────

export interface IngestionLimits {
  maxSamplesPerSec: number;
  maxActiveSeries: number;
  seriesWindowSeconds: number;
  dedupWindowSeconds: number;
}

export const DEFAULT_MAX_SAMPLES_PER_SEC = 10;
export const DEFAULT_MAX_ACTIVE_SERIES = 50;
export const DEFAULT_SERIES_WINDOW_SECONDS = 300;
export const DEFAULT_DEDUP_WINDOW_SECONDS = 10;

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const n = parseInt(raw ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Read limits per call so tests and operators can change env without reload. */
export function getIngestionLimits(
  env: Record<string, string | undefined> = process.env
): IngestionLimits {
  return {
    maxSamplesPerSec: parsePositiveInt(env.INGEST_MAX_SAMPLES_PER_SEC, DEFAULT_MAX_SAMPLES_PER_SEC),
    maxActiveSeries: parsePositiveInt(env.INGEST_MAX_ACTIVE_SERIES, DEFAULT_MAX_ACTIVE_SERIES),
    seriesWindowSeconds: parsePositiveInt(env.INGEST_SERIES_WINDOW_SECONDS, DEFAULT_SERIES_WINDOW_SECONDS),
    dedupWindowSeconds: parsePositiveInt(env.INGEST_DEDUP_WINDOW_SECONDS, DEFAULT_DEDUP_WINDOW_SECONDS),
  };
}

// ── Key identity ─────────────────────────────────────────────────────────────

/**
 * Stable, non-reversible identity for an API key. Raw bearer tokens must
 * never appear in logs, metrics labels, or quota state.
 */
export function fingerprintApiKey(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex').slice(0, 16);
}

/** Max accepted length for a client-supplied idempotency key. */
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

export interface DerivedKeyParts {
  nodeId: string;
  clientType: string;
  blockHeight: number;
  blockHash: string | null;
  timestamp: Date;
}

/**
 * Derive an idempotency key for a delivery that carried none. The timestamp
 * is bucketed into INGEST_DEDUP_WINDOW_SECONDS windows so a retry/dual-write
 * of the same sample lands on the same key while the node's next heartbeat
 * (new window and/or new block) does not.
 */
export function deriveIdempotencyKey(
  parts: DerivedKeyParts,
  windowSeconds: number = DEFAULT_DEDUP_WINDOW_SECONDS
): string {
  const bucket = Math.floor(parts.timestamp.getTime() / 1000 / windowSeconds);
  const material = [
    'derived',
    parts.nodeId,
    parts.clientType,
    String(parts.blockHeight),
    parts.blockHash ?? '',
    String(bucket),
  ].join('|');
  return 'd_' + crypto.createHash('sha256').update(material).digest('hex').slice(0, 32);
}

/**
 * Resolve the effective idempotency key for a request: a valid client key
 * wins; otherwise derive one. Client keys longer than the cap or empty after
 * trimming are ignored (fall through to derived) rather than rejected — a
 * malformed dedup hint must not lose telemetry.
 */
export function resolveIdempotencyKey(
  clientKey: string | null | undefined,
  parts: DerivedKeyParts,
  windowSeconds: number = DEFAULT_DEDUP_WINDOW_SECONDS
): { key: string; source: 'client' | 'derived' } {
  const trimmed = clientKey?.trim();
  if (trimmed && trimmed.length <= MAX_IDEMPOTENCY_KEY_LENGTH) {
    return { key: `c_${trimmed}`, source: 'client' };
  }
  return { key: deriveIdempotencyKey(parts, windowSeconds), source: 'derived' };
}

// ── Per-key quota state (in-memory) ──────────────────────────────────────────

interface KeyState {
  bucket: TokenBucket;
  /** seriesId → last-seen ms, for the sliding active-series window */
  series: Map<string, number>;
  accepted: number;
  rejected: number;
  duplicates: number;
  /** acceptance timestamps (ms) for a trailing samples/sec usage reading */
  recentAccepted: number[];
}

const keyStates = new Map<string, KeyState>();

function stateFor(fingerprint: string, limits: IngestionLimits): KeyState {
  let s = keyStates.get(fingerprint);
  if (!s) {
    s = {
      bucket: new TokenBucket(limits.maxSamplesPerSec, limits.maxSamplesPerSec * 2),
      series: new Map(),
      accepted: 0,
      rejected: 0,
      duplicates: 0,
      recentAccepted: [],
    };
    keyStates.set(fingerprint, s);
  }
  return s;
}

export type QuotaRejectionReason = 'samples_per_sec' | 'active_series';

export interface QuotaCheckResult {
  ok: boolean;
  reason?: QuotaRejectionReason;
  limit?: number;
  current?: number;
}

/** Bound trailing-rate bookkeeping. */
const RATE_WINDOW_MS = 10_000;

/**
 * Check and consume quota for one accepted sample from `fingerprint`
 * reporting series `seriesId`. On rejection nothing is consumed beyond the
 * rate-limit token (a rejected sample IS inbound load) and the series map is
 * left untouched, so a retry after the window still gets a fair check.
 */
export function checkIngestionQuota(
  fingerprint: string,
  seriesId: string,
  now: number = Date.now(),
  limits: IngestionLimits = getIngestionLimits()
): QuotaCheckResult {
  const state = stateFor(fingerprint, limits);

  if (!state.bucket.tryConsume(now)) {
    state.rejected += 1;
    const recentRate = state.recentAccepted.filter((t) => now - t <= RATE_WINDOW_MS).length /
      (RATE_WINDOW_MS / 1000);
    return {
      ok: false,
      reason: 'samples_per_sec',
      limit: limits.maxSamplesPerSec,
      current: Math.round(recentRate * 10) / 10,
    };
  }

  // Expire series outside the sliding window before counting.
  for (const [id, lastSeen] of state.series) {
    if (now - lastSeen > limits.seriesWindowSeconds * 1000) state.series.delete(id);
  }
  if (!state.series.has(seriesId) && state.series.size >= limits.maxActiveSeries) {
    state.rejected += 1;
    return {
      ok: false,
      reason: 'active_series',
      limit: limits.maxActiveSeries,
      current: state.series.size,
    };
  }

  state.series.set(seriesId, now);
  state.accepted += 1;
  state.recentAccepted.push(now);
  while (state.recentAccepted.length > 0 && now - state.recentAccepted[0]! > RATE_WINDOW_MS) {
    state.recentAccepted.shift();
  }
  return { ok: true };
}

/** Count a duplicate delivery for per-key usage visibility. */
export function recordIngestDuplicate(fingerprint: string): void {
  stateFor(fingerprint, getIngestionLimits()).duplicates += 1;
}

// ── Usage visibility ─────────────────────────────────────────────────────────

export interface IngestionUsage {
  keyFingerprint: string;
  activeSeries: number;
  /** accepted samples/sec over the trailing 10s */
  samplesPerSec: number;
  acceptedTotal: number;
  rejectedTotal: number;
  duplicatesTotal: number;
}

/**
 * Snapshot per-key usage. With `fingerprint`, only that key (a node-scoped
 * key sees itself); without it, every key seen this process lifetime
 * (master-key view). Counters are process-local — the authoritative dedup
 * record lives in skynet.ingestion_idempotency.
 */
export function getIngestionUsage(
  fingerprint?: string,
  now: number = Date.now(),
  limits: IngestionLimits = getIngestionLimits()
): IngestionUsage[] {
  const snapshot = (fp: string, s: KeyState): IngestionUsage => {
    let active = 0;
    for (const lastSeen of s.series.values()) {
      if (now - lastSeen <= limits.seriesWindowSeconds * 1000) active += 1;
    }
    const recent = s.recentAccepted.filter((t) => now - t <= RATE_WINDOW_MS).length;
    return {
      keyFingerprint: fp,
      activeSeries: active,
      samplesPerSec: recent / (RATE_WINDOW_MS / 1000),
      acceptedTotal: s.accepted,
      rejectedTotal: s.rejected,
      duplicatesTotal: s.duplicates,
    };
  };

  if (fingerprint) {
    const s = keyStates.get(fingerprint);
    return s ? [snapshot(fingerprint, s)] : [];
  }
  return [...keyStates.entries()].map(([fp, s]) => snapshot(fp, s));
}

/** Test hook: clear all in-memory quota/usage state. */
export function resetIngestionGuards(): void {
  keyStates.clear();
}

// ── Durable idempotency (skynet.ingestion_idempotency, migration 148) ────────

/**
 * Record an idempotency key. Returns true when this is the first delivery
 * (caller must persist the sample), false when the key was already recorded
 * (duplicate — acknowledge without writing again).
 *
 * Fails open: if the table is missing (migration 148 not applied) or the DB
 * errors, the delivery is treated as new so ingestion is never blocked by
 * the dedup layer itself.
 */
export async function recordIdempotencyKey(
  key: string,
  keyFingerprint: string,
  nodeId: string
): Promise<boolean> {
  const { query } = await import('./db');
  try {
    const inserted = await query(
      `INSERT INTO skynet.ingestion_idempotency (idempotency_key, key_fingerprint, node_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING idempotency_key`,
      [key, keyFingerprint, nodeId]
    );
    if ((inserted.rowCount ?? 0) > 0) return true;

    // Duplicate: bump observability counters, best-effort.
    await query(
      `UPDATE skynet.ingestion_idempotency
          SET last_seen = NOW(), delivery_count = delivery_count + 1
        WHERE idempotency_key = $1`,
      [key]
    ).catch((err) => {
      logger.warn('[IngestionGuard] Failed to bump duplicate counters', { err });
    });
    return false;
  } catch (err) {
    logger.warn('[IngestionGuard] Idempotency store unavailable, failing open', { err });
    return true;
  }
}
