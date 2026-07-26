/**
 * Active/Passive Failover-Pair Monitoring (Issue #737)
 *
 * Many XDC masternode operators run an informal primary + standby pair under
 * a single masternode identity for high availability. This module gives
 * SkyNet a concept of such pairs:
 *
 * 1. Pairing registry (migration 165): an operator declares the primary and
 *    standby node (ethstats node names from skynet.nodes.name) serving one
 *    masternode coinbase, via POST /api/v1/masternodes/failover-pairs.
 *
 * 2. Concurrent-signing alerts: when both paired nodes report signing for
 *    the masternode within the same detection window, a critical alert is
 *    emitted naming both nodes. This is the direct precursor to
 *    double-signing and is distinct from a confirmed equivocation (#736),
 *    which requires two different sealed blocks at the same height.
 *
 * 3. Failover events with time-to-recover: when the active signer switches
 *    (primary stops signing, standby starts — or a failback), one event is
 *    recorded with ttr_seconds = gap between the previous signer's last
 *    observed signature and the new signer's first.
 *
 * Signing signal: a paired node counts as signing when its latest
 * skynet.nodes row reports mining = true with the pair's coinbase, and the
 * report is fresh (last_seen within the detection window). Caveat: the
 * mining flag is node-reported via ethstats, so a standby that misreports
 * its mining state can yield a false positive — events are operational
 * evidence, not consensus proof.
 *
 * Detection state (active node, per-node last-signed timestamps, signing-run
 * starts, ongoing-overlap marker) is kept in failover_pairs.monitor_state
 * (JSONB) so the periodic scan is a deterministic reducer over samples; the
 * pure reducer below is unit-tested without IO. Planned failovers — standby
 * starts only after the primary was observed stopped — never fire the
 * concurrent-signing alert.
 *
 * Degradation contract (mirrors lib/equivocation-detector.ts): DB failures
 * caused by a missing migration 165 (SQLSTATE 42P01) return null /
 * `persisted: false` so API callers degrade gracefully instead of a 500.
 */

import { queryAll, queryOne } from '@/lib/db';
import { logger } from '@/lib/logger';
import { normalizeAddress, toXdcAddress } from '@/lib/sealing-accountability';

// ──────────────────────────────────────────────────────────────
// Types
// ──────────────────────────────────────────────────────────────

export interface FailoverPair {
  id?: string;
  /** Masternode coinbase, lowercase 0x form. */
  masternode: string;
  xdcAddress?: string;
  /** Ethstats node name of the primary node. */
  primaryNode: string;
  /** Ethstats node name of the standby node. */
  standbyNode: string;
  label: string | null;
  enabled: boolean;
  detectionWindowSecs: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface PairInput {
  primaryNode?: unknown;
  standbyNode?: unknown;
  label?: unknown;
  enabled?: unknown;
  detectionWindowSecs?: unknown;
}

export interface PairValidationResult {
  valid: boolean;
  error?: string;
  value?: Pick<FailoverPair, 'primaryNode' | 'standbyNode' | 'label' | 'enabled' | 'detectionWindowSecs'>;
}

export const MIN_DETECTION_WINDOW_SECS = 10;
export const MAX_DETECTION_WINDOW_SECS = 3600;
export const DEFAULT_DETECTION_WINDOW_SECS = 120;
const MAX_NODE_NAME_LENGTH = 255;
const MAX_LABEL_LENGTH = 255;

/** Which physical node of a pair is meant here. */
export type PairNode = 'primary' | 'standby';

/** One timestamped observation of both paired nodes' signing state. */
export interface PairSample {
  primarySigning: boolean;
  standbySigning: boolean;
  /** Observation time, ms since epoch. */
  observedAt: number;
}

/**
 * Scan cursor persisted in failover_pairs.monitor_state. Tracks the active
 * signer, each node's last-observed signing state and current signing-run
 * start, and the start of any ongoing overlap episode (so an overlap fires
 * exactly one alert until it clears).
 */
export interface PairMonitorState {
  activeNode: PairNode | null;
  primaryLastSignedAt: number | null;
  standbyLastSignedAt: number | null;
  /** Last observed signing flags (used for the windowed overlap check). */
  primarySigning: boolean;
  standbySigning: boolean;
  /** Start of each node's current signing run (null while not signing). */
  primaryRunStart: number | null;
  standbyRunStart: number | null;
  /** Start of the ongoing overlap episode; null when no overlap. */
  concurrentSince: number | null;
}

export interface ConcurrentSigningEvent {
  type: 'concurrent_signing';
  /** Later of the two nodes' current run starts — when the overlap began. */
  overlapStartedAt: number;
  detectedAt: number;
}

export interface FailoverTransitionEvent {
  type: 'failover';
  fromNode: PairNode;
  toNode: PairNode;
  /** Previous signer's last observed signature (null if never observed). */
  fromLastSignedAt: number | null;
  /** New signer's current-run start. */
  toFirstSignedAt: number;
  /** Seconds from fromLastSignedAt to toFirstSignedAt; 0 when the runs
   *  overlapped, null when fromLastSignedAt is unknown. */
  ttrSeconds: number | null;
  detectedAt: number;
}

export type PairMonitorEvent = ConcurrentSigningEvent | FailoverTransitionEvent;

export interface FailoverEventRecord {
  id?: string;
  pairId?: string;
  masternode: string;
  xdcAddress?: string;
  eventType: 'failover' | 'concurrent_signing';
  fromNode: string | null;
  toNode: string | null;
  fromLastSignedAt: string | null;
  toFirstSignedAt: string | null;
  ttrSeconds: number | null;
  overlapStartedAt: string | null;
  detectedAt?: string;
}

// ──────────────────────────────────────────────────────────────
// Pure computation (unit-tested without IO)
// ──────────────────────────────────────────────────────────────

export function initialMonitorState(): PairMonitorState {
  return {
    activeNode: null,
    primaryLastSignedAt: null,
    standbyLastSignedAt: null,
    primarySigning: false,
    standbySigning: false,
    primaryRunStart: null,
    standbyRunStart: null,
    concurrentSince: null,
  };
}

/** Tolerate partial/garbage monitor_state JSONB from the DB. */
export function parseMonitorState(raw: unknown): PairMonitorState {
  const base = initialMonitorState();
  if (!raw || typeof raw !== 'object') return base;
  const r = raw as Record<string, unknown>;
  const num = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? v : null;
  return {
    activeNode: r.activeNode === 'primary' || r.activeNode === 'standby' ? r.activeNode : null,
    primaryLastSignedAt: num(r.primaryLastSignedAt),
    standbyLastSignedAt: num(r.standbyLastSignedAt),
    primarySigning: r.primarySigning === true,
    standbySigning: r.standbySigning === true,
    primaryRunStart: num(r.primaryRunStart),
    standbyRunStart: num(r.standbyRunStart),
    concurrentSince: num(r.concurrentSince),
  };
}

/**
 * Fold one sample into the pair state, emitting events.
 *
 * Overlap rule ("both sign within the same detection window"): both nodes
 * signing in this sample, OR one signing now while the other's LAST
 * OBSERVED state was signing and that signature is no older than
 * detectionWindowSecs. A node explicitly observed not-signing breaks the
 * window immediately — this is what keeps a planned failover (standby
 * starts only after the primary was seen stopped) from alerting.
 *
 * Failover rule: the active signer changes once a node is observed signing
 * while the previously active node is not signing in this sample. The first
 * observation of an active node establishes the baseline and is NOT a
 * failover. TTR is the gap between the previous signer's last observed
 * signature and the new signer's run start, clamped at 0 (runs overlapped).
 */
export function evaluateSample(
  prev: PairMonitorState,
  sample: PairSample,
  detectionWindowSecs: number,
): { state: PairMonitorState; events: PairMonitorEvent[] } {
  const t = sample.observedAt;
  const windowMs = detectionWindowSecs * 1000;
  const state: PairMonitorState = { ...prev };
  const events: PairMonitorEvent[] = [];

  // Update per-node signing runs / last-signed timestamps.
  for (const node of ['primary', 'standby'] as const) {
    const signing = node === 'primary' ? sample.primarySigning : sample.standbySigning;
    const runStartKey = node === 'primary' ? 'primaryRunStart' : 'standbyRunStart';
    const lastSignedKey = node === 'primary' ? 'primaryLastSignedAt' : 'standbyLastSignedAt';
    const signingKey = node === 'primary' ? 'primarySigning' : 'standbySigning';
    if (signing) {
      if (!state[signingKey]) state[runStartKey] = t; // new signing run
      state[lastSignedKey] = t;
    } else {
      state[runStartKey] = null;
    }
    state[signingKey] = signing;
  }

  // Windowed overlap: a node seen signing within the window and never
  // observed stopped since still counts as signing.
  const primaryInWindow =
    sample.primarySigning ||
    (prev.primarySigning && prev.primaryLastSignedAt != null && t - prev.primaryLastSignedAt <= windowMs);
  const standbyInWindow =
    sample.standbySigning ||
    (prev.standbySigning && prev.standbyLastSignedAt != null && t - prev.standbyLastSignedAt <= windowMs);
  const overlap = primaryInWindow && standbyInWindow;

  if (overlap && state.concurrentSince == null) {
    // Overlap began when the later of the two current runs started.
    const starts = [state.primaryRunStart, state.standbyRunStart].filter(
      (v): v is number => v != null,
    );
    state.concurrentSince = starts.length > 0 ? Math.max(...starts) : t;
    events.push({
      type: 'concurrent_signing',
      overlapStartedAt: state.concurrentSince,
      detectedAt: t,
    });
  } else if (!overlap) {
    state.concurrentSince = null;
  }

  // Failover: active signer switches. A node signing now becomes active;
  // when neither signs, keep the previous baseline (masternode down is not
  // a failover — whoever signs next resumes or takes over then).
  const current: PairNode | null = sample.primarySigning
    ? 'primary'
    : sample.standbySigning
      ? 'standby'
      : null;

  if (current != null && state.activeNode != null && current !== state.activeNode) {
    const fromLastSignedAt =
      current === 'primary' ? state.standbyLastSignedAt : state.primaryLastSignedAt;
    const toFirstSignedAt =
      current === 'primary' ? state.primaryRunStart : state.standbyRunStart;
    const ttrSeconds =
      fromLastSignedAt != null && toFirstSignedAt != null
        ? Math.max(0, Math.round(((toFirstSignedAt - fromLastSignedAt) / 1000) * 10) / 10)
        : null;
    events.push({
      type: 'failover',
      fromNode: state.activeNode,
      toNode: current,
      fromLastSignedAt,
      toFirstSignedAt: toFirstSignedAt ?? t,
      ttrSeconds,
      detectedAt: t,
    });
  }
  if (current != null) state.activeNode = current;

  return { state, events };
}

/**
 * Validate operator-supplied pair fields. Node names must differ; the
 * detection window is clamped to [10s, 3600s]; `enabled` defaults to true.
 */
export function validatePairInput(input: PairInput): PairValidationResult {
  if (input == null || typeof input !== 'object') {
    return { valid: false, error: 'Request body must be an object' };
  }

  const primaryNode = typeof input.primaryNode === 'string' ? input.primaryNode.trim() : '';
  const standbyNode = typeof input.standbyNode === 'string' ? input.standbyNode.trim() : '';
  if (!primaryNode) return { valid: false, error: 'primaryNode is required' };
  if (!standbyNode) return { valid: false, error: 'standbyNode is required' };
  if (primaryNode.length > MAX_NODE_NAME_LENGTH || standbyNode.length > MAX_NODE_NAME_LENGTH) {
    return { valid: false, error: `node names must be at most ${MAX_NODE_NAME_LENGTH} characters` };
  }
  if (primaryNode === standbyNode) {
    return { valid: false, error: 'primaryNode and standbyNode must be different nodes' };
  }

  let label: string | null = null;
  if (input.label != null) {
    if (typeof input.label !== 'string') return { valid: false, error: 'label must be a string' };
    const trimmed = input.label.trim();
    if (trimmed.length > MAX_LABEL_LENGTH) {
      return { valid: false, error: `label must be at most ${MAX_LABEL_LENGTH} characters` };
    }
    label = trimmed === '' ? null : trimmed;
  }

  let enabled = true;
  if (input.enabled != null) {
    if (typeof input.enabled !== 'boolean') return { valid: false, error: 'enabled must be a boolean' };
    enabled = input.enabled;
  }

  let detectionWindowSecs = DEFAULT_DETECTION_WINDOW_SECS;
  if (input.detectionWindowSecs != null) {
    const n = Number(input.detectionWindowSecs);
    if (!Number.isFinite(n)) return { valid: false, error: 'detectionWindowSecs must be a number' };
    detectionWindowSecs = Math.trunc(n);
    if (
      detectionWindowSecs < MIN_DETECTION_WINDOW_SECS ||
      detectionWindowSecs > MAX_DETECTION_WINDOW_SECS
    ) {
      return {
        valid: false,
        error: `detectionWindowSecs must be between ${MIN_DETECTION_WINDOW_SECS} and ${MAX_DETECTION_WINDOW_SECS}`,
      };
    }
  }

  return { valid: true, value: { primaryNode, standbyNode, label, enabled, detectionWindowSecs } };
}

// ──────────────────────────────────────────────────────────────
// Persistence: pair registry (migration 165)
// ──────────────────────────────────────────────────────────────

interface PairRow {
  id: string;
  masternode: string;
  primary_node: string;
  standby_node: string;
  label: string | null;
  enabled: boolean;
  detection_window_secs: number;
  monitor_state: unknown;
  created_at: string;
  updated_at: string;
}

function rowToPair(r: PairRow): FailoverPair {
  return {
    id: r.id,
    masternode: r.masternode,
    xdcAddress: toXdcAddress(r.masternode),
    primaryNode: r.primary_node,
    standbyNode: r.standby_node,
    label: r.label,
    enabled: r.enabled,
    detectionWindowSecs: r.detection_window_secs,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function isUndefinedTableError(error: unknown): boolean {
  return (error as { code?: string })?.code === '42P01';
}

/** List registered pairs, newest first. Null when migration 165 missing. */
export async function listPairs(): Promise<FailoverPair[] | null> {
  try {
    const rows = await queryAll<PairRow>(
      `SELECT id, masternode, primary_node, standby_node, label, enabled,
              detection_window_secs, monitor_state, created_at, updated_at
         FROM skynet.failover_pairs
        ORDER BY created_at DESC`,
    );
    return rows.map(rowToPair);
  } catch (error) {
    if (isUndefinedTableError(error)) return null;
    throw error;
  }
}

/**
 * Register or update a pair. Upserting preserves the monitor cursor so a
 * config change does not reset detection state — unless the node names
 * changed, in which case the cursor is meaningless and is reset.
 * Returns the stored pair, or null when persistence is unavailable.
 */
export async function upsertPair(
  masternode: string,
  input: Pick<FailoverPair, 'primaryNode' | 'standbyNode' | 'label' | 'enabled' | 'detectionWindowSecs'>,
): Promise<FailoverPair | null> {
  try {
    const row = await queryOne<PairRow>(
      `INSERT INTO skynet.failover_pairs
         (masternode, primary_node, standby_node, label, enabled, detection_window_secs)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (masternode) DO UPDATE SET
         primary_node = EXCLUDED.primary_node,
         standby_node = EXCLUDED.standby_node,
         label        = EXCLUDED.label,
         enabled      = EXCLUDED.enabled,
         detection_window_secs = EXCLUDED.detection_window_secs,
         monitor_state = CASE
           WHEN skynet.failover_pairs.primary_node = EXCLUDED.primary_node
            AND skynet.failover_pairs.standby_node = EXCLUDED.standby_node
             THEN skynet.failover_pairs.monitor_state
           ELSE '{}'::jsonb
         END,
         updated_at = NOW()
       RETURNING id, masternode, primary_node, standby_node, label, enabled,
                 detection_window_secs, monitor_state, created_at, updated_at`,
      [
        normalizeAddress(masternode),
        input.primaryNode,
        input.standbyNode,
        input.label,
        input.enabled,
        input.detectionWindowSecs,
      ],
    );
    return row ? rowToPair(row) : null;
  } catch (error) {
    if (isUndefinedTableError(error)) return null;
    throw error;
  }
}

// ──────────────────────────────────────────────────────────────
// IO: scan pairs, persist events, alert on new ones
// ──────────────────────────────────────────────────────────────

/**
 * Sample current signing state for one pair from skynet.nodes. A node
 * counts as signing when its freshest row reports mining = true with the
 * pair's coinbase and the report is no older than the detection window
 * (a node that stopped reporting cannot be actively signing). Multiple
 * rows per name (per chain) collapse to the most recently seen one.
 */
async function samplePair(pair: FailoverPair, nowMs: number): Promise<PairSample> {
  const windowSecs = pair.detectionWindowSecs;
  const rows = await queryAll<{ name: string; signing: boolean }>(
    `SELECT DISTINCT ON (name) name,
            (mining IS TRUE
             AND LOWER(coinbase) = $2
             AND last_seen >= NOW() - make_interval(secs => $3)) AS signing
       FROM skynet.nodes
      WHERE name = ANY($1)
      ORDER BY name, last_seen DESC NULLS LAST`,
    [[pair.primaryNode, pair.standbyNode], pair.masternode, windowSecs],
  );

  const byName = new Map(rows.map((r) => [r.name, r.signing === true]));
  return {
    primarySigning: byName.get(pair.primaryNode) === true,
    standbySigning: byName.get(pair.standbyNode) === true,
    observedAt: nowMs,
  };
}

async function saveMonitorState(pairId: string, state: PairMonitorState): Promise<void> {
  await queryAll(
    `UPDATE skynet.failover_pairs SET monitor_state = $2 WHERE id = $1`,
    [pairId, JSON.stringify(state)],
  );
}

/**
 * Persist detected events; idempotent via the two partial unique indexes
 * (one row per overlap episode / per failover transition). Returns only the
 * events that were newly inserted.
 */
async function recordPairEvents(
  pair: FailoverPair,
  events: PairMonitorEvent[],
): Promise<PairMonitorEvent[]> {
  const inserted: PairMonitorEvent[] = [];
  for (const event of events) {
    if (event.type === 'concurrent_signing') {
      const rows = await queryAll<{ id: string }>(
        `INSERT INTO skynet.failover_events
           (pair_id, masternode, event_type, overlap_started_at)
         VALUES ($1, $2, 'concurrent_signing', to_timestamp($3 / 1000.0))
         ON CONFLICT (pair_id, overlap_started_at) WHERE event_type = 'concurrent_signing'
         DO NOTHING
         RETURNING id`,
        [pair.id, pair.masternode, event.overlapStartedAt],
      );
      if (rows.length > 0) inserted.push(event);
    } else {
      const rows = await queryAll<{ id: string }>(
        `INSERT INTO skynet.failover_events
           (pair_id, masternode, event_type, from_node, to_node,
            from_last_signed_at, to_first_signed_at, ttr_seconds)
         VALUES ($1, $2, 'failover', $3, $4,
                 to_timestamp($5 / 1000.0), to_timestamp($6 / 1000.0), $7)
         ON CONFLICT (pair_id, from_node, to_node, to_first_signed_at) WHERE event_type = 'failover'
         DO NOTHING
         RETURNING id`,
        [
          pair.id,
          pair.masternode,
          event.fromNode,
          event.toNode,
          event.fromLastSignedAt,
          event.toFirstSignedAt,
          event.ttrSeconds,
        ],
      );
      if (rows.length > 0) inserted.push(event);
    }
  }
  return inserted;
}

/** Critical alert naming both paired nodes (double-sign precursor). */
async function sendConcurrentSigningAlert(
  pair: FailoverPair,
  event: ConcurrentSigningEvent,
): Promise<void> {
  const description =
    `Both nodes of the failover pair for masternode ${toXdcAddress(pair.masternode)} ` +
    `(${pair.masternode}) are signing concurrently: primary "${pair.primaryNode}" and ` +
    `standby "${pair.standbyNode}". Concurrent signing by an active/passive pair is the ` +
    `direct precursor to double-signing — stop one node immediately.`;

  try {
    const { deliverAlert } = await import('./alert-delivery');
    await deliverAlert({
      id: Math.floor(event.overlapStartedAt / 1000),
      node_id: '',
      type: 'failover_pair_concurrent_signing',
      severity: 'critical',
      title:
        `Concurrent signing: "${pair.primaryNode}" and "${pair.standbyNode}" ` +
        `both active for ${toXdcAddress(pair.masternode)}`,
      description,
      detected_at: new Date(event.detectedAt).toISOString(),
      status: 'active',
    });
  } catch (error) {
    logger.error('[FailoverMonitor] Failed to deliver concurrent-signing alert', {
      message: (error as Error)?.message,
    });
  }
}

export interface FailoverScanResult {
  scannedPairs: number;
  events: PairMonitorEvent[];
  newEvents: PairMonitorEvent[];
  /** false when persistence was unavailable (migration 165 not applied). */
  persisted: boolean;
}

/**
 * Scan all enabled pairs once: sample node states, fold into each pair's
 * monitor cursor, persist new events and alert on concurrent-signing
 * episodes. DB failures (e.g. migration 165 not applied yet) are tolerated:
 * the scan reports `persisted: false` and skips alerting (alerts would
 * re-fire on every scan without idempotent persistence).
 */
export async function scanFailoverPairs(nowMs: number = Date.now()): Promise<FailoverScanResult> {
  const empty: FailoverScanResult = { scannedPairs: 0, events: [], newEvents: [], persisted: true };

  let pairRows: PairRow[];
  try {
    pairRows = await queryAll<PairRow>(
      `SELECT id, masternode, primary_node, standby_node, label, enabled,
              detection_window_secs, monitor_state, created_at, updated_at
         FROM skynet.failover_pairs
        WHERE enabled IS TRUE`,
    );
  } catch (error) {
    if (isUndefinedTableError(error)) {
      logger.warn('[FailoverMonitor] Pair registry unavailable (migration 165?)');
      return { ...empty, persisted: false };
    }
    throw error;
  }

  const allEvents: PairMonitorEvent[] = [];
  const allNew: PairMonitorEvent[] = [];

  for (const row of pairRows) {
    const pair = rowToPair(row);
    try {
      const sample = await samplePair(pair, nowMs);
      const { state, events } = evaluateSample(
        parseMonitorState(row.monitor_state),
        sample,
        pair.detectionWindowSecs,
      );

      allEvents.push(...events);
      const newEvents = events.length > 0 ? await recordPairEvents(pair, events) : [];
      await saveMonitorState(row.id, state);

      for (const event of newEvents) {
        if (event.type === 'concurrent_signing') {
          logger.warn('[FailoverMonitor] Concurrent signing detected', {
            masternode: pair.masternode,
            primaryNode: pair.primaryNode,
            standbyNode: pair.standbyNode,
          });
          await sendConcurrentSigningAlert(pair, event);
        } else {
          logger.info('[FailoverMonitor] Failover detected', {
            masternode: pair.masternode,
            fromNode: event.fromNode,
            toNode: event.toNode,
            ttrSeconds: event.ttrSeconds,
          });
        }
      }
      allNew.push(...newEvents);
    } catch (error) {
      // One broken pair must not abort the scan of the others.
      logger.warn('[FailoverMonitor] Pair scan failed', {
        masternode: pair.masternode,
        message: (error as Error)?.message,
      });
    }
  }

  return { scannedPairs: pairRows.length, events: allEvents, newEvents: allNew, persisted: true };
}

// ──────────────────────────────────────────────────────────────
// Reads: failover history + TTR metrics
// ──────────────────────────────────────────────────────────────

interface EventRow {
  id: string;
  pair_id: string;
  masternode: string;
  event_type: 'failover' | 'concurrent_signing';
  from_node: string | null;
  to_node: string | null;
  from_last_signed_at: string | null;
  to_first_signed_at: string | null;
  ttr_seconds: string | null;
  overlap_started_at: string | null;
  detected_at: string;
}

function rowToEvent(r: EventRow): FailoverEventRecord {
  return {
    id: r.id,
    pairId: r.pair_id,
    masternode: r.masternode,
    xdcAddress: toXdcAddress(r.masternode),
    eventType: r.event_type,
    fromNode: r.from_node,
    toNode: r.to_node,
    fromLastSignedAt: r.from_last_signed_at,
    toFirstSignedAt: r.to_first_signed_at,
    ttrSeconds: r.ttr_seconds != null ? Number(r.ttr_seconds) : null,
    overlapStartedAt: r.overlap_started_at,
    detectedAt: r.detected_at,
  };
}

export interface FailoverEventFilters {
  limit?: number;
  offset?: number;
  /** Masternode address (0x/xdc, case-insensitive). */
  address?: string;
  eventType?: 'failover' | 'concurrent_signing';
}

/**
 * List recorded failover / concurrent-signing events, newest first.
 * Returns null when migration 165 has not been applied yet so callers can
 * answer with a graceful "persistence unavailable" payload instead of a 500.
 */
export async function listFailoverEvents(
  filters: FailoverEventFilters = {},
): Promise<{ events: FailoverEventRecord[]; total: number } | null> {
  const limit = Math.min(Math.max(filters.limit ?? 20, 1), 100);
  const offset = Math.max(filters.offset ?? 0, 0);

  const where: string[] = [];
  const params: unknown[] = [];
  if (filters.address) {
    params.push(normalizeAddress(filters.address));
    where.push(`masternode = $${params.length}`);
  }
  if (filters.eventType) {
    params.push(filters.eventType);
    where.push(`event_type = $${params.length}`);
  }
  const whereClause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  try {
    const rows = await queryAll<EventRow & { total_count: string }>(
      `SELECT id, pair_id, masternode, event_type, from_node, to_node,
              from_last_signed_at, to_first_signed_at, ttr_seconds,
              overlap_started_at, detected_at,
              COUNT(*) OVER () AS total_count
         FROM skynet.failover_events
         ${whereClause}
         ORDER BY detected_at DESC, id DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    );

    return {
      events: rows.map(rowToEvent),
      total: rows.length > 0 ? Number(rows[0]?.total_count ?? 0) : 0,
    };
  } catch (error) {
    if (isUndefinedTableError(error)) return null;
    throw error;
  }
}

export interface FailoverTtrSummary {
  failoversTotal: number;
  failoversLast24h: number;
  concurrentSigningTotal: number;
  concurrentSigningLast24h: number;
  /** Time-to-recover stats over failover events with a known TTR. */
  avgTtrSeconds: number | null;
  minTtrSeconds: number | null;
  maxTtrSeconds: number | null;
  lastFailoverAt: string | null;
}

/**
 * TTR metrics + event counters, optionally scoped to one masternode.
 * Null when the table is not migrated yet.
 */
export async function summarizeFailovers(address?: string): Promise<FailoverTtrSummary | null> {
  const params: unknown[] = [];
  let whereClause = '';
  if (address) {
    params.push(normalizeAddress(address));
    whereClause = 'WHERE masternode = $1';
  }

  try {
    const rows = await queryAll<{
      failovers_total: string;
      failovers_last_24h: string;
      concurrent_total: string;
      concurrent_last_24h: string;
      avg_ttr: string | null;
      min_ttr: string | null;
      max_ttr: string | null;
      last_failover_at: string | null;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE event_type = 'failover') AS failovers_total,
         COUNT(*) FILTER (WHERE event_type = 'failover'
                          AND detected_at >= NOW() - INTERVAL '24 hours') AS failovers_last_24h,
         COUNT(*) FILTER (WHERE event_type = 'concurrent_signing') AS concurrent_total,
         COUNT(*) FILTER (WHERE event_type = 'concurrent_signing'
                          AND detected_at >= NOW() - INTERVAL '24 hours') AS concurrent_last_24h,
         AVG(ttr_seconds) FILTER (WHERE event_type = 'failover' AND ttr_seconds IS NOT NULL) AS avg_ttr,
         MIN(ttr_seconds) FILTER (WHERE event_type = 'failover' AND ttr_seconds IS NOT NULL) AS min_ttr,
         MAX(ttr_seconds) FILTER (WHERE event_type = 'failover' AND ttr_seconds IS NOT NULL) AS max_ttr,
         MAX(detected_at) FILTER (WHERE event_type = 'failover') AS last_failover_at
       FROM skynet.failover_events
       ${whereClause}`,
      params,
    );
    const r = rows[0];
    const num = (v: string | null | undefined): number | null =>
      v != null ? Math.round(Number(v) * 10) / 10 : null;
    return {
      failoversTotal: Number(r?.failovers_total ?? 0),
      failoversLast24h: Number(r?.failovers_last_24h ?? 0),
      concurrentSigningTotal: Number(r?.concurrent_total ?? 0),
      concurrentSigningLast24h: Number(r?.concurrent_last_24h ?? 0),
      avgTtrSeconds: num(r?.avg_ttr),
      minTtrSeconds: num(r?.min_ttr),
      maxTtrSeconds: num(r?.max_ttr),
      lastFailoverAt: r?.last_failover_at ?? null,
    };
  } catch (error) {
    if (isUndefinedTableError(error)) return null;
    throw error;
  }
}
