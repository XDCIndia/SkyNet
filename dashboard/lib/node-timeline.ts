/**
 * XDC SkyNet — per-node unified health timeline (#493)
 *
 * Pure merge/ordering logic that interleaves the per-node event sources
 * (heartbeats from node_metrics, block-height stalls derived from those same
 * samples, incidents, alerts, restarts) into one chronological feed.
 *
 * Kept free of db/network imports so it is unit-testable in isolation; the
 * API route at app/api/v1/nodes/[id]/timeline/route.ts does the querying and
 * hands raw rows to buildTimeline().
 */

export type TimelineEventKind = 'heartbeat' | 'stall' | 'incident' | 'alert' | 'restart';

export type TimelineSeverity = 'critical' | 'warning' | 'info';

export interface TimelineEvent {
  /** Stable, unique within a response: `${kind}:${source-id}` */
  id: string;
  kind: TimelineEventKind;
  /** ISO-8601 timestamp */
  timestamp: string;
  severity: TimelineSeverity;
  title: string;
  details?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Raw row shapes (as returned by the SQL queries in the route)
// ---------------------------------------------------------------------------

export interface MetricSample {
  collected_at: string | Date;
  block_height: number | string | null;
  peer_count?: number | null;
  cpu_percent?: number | null;
  memory_percent?: number | null;
  disk_percent?: number | null;
}

export interface IncidentRow {
  id: number | string;
  type?: string | null;
  severity?: string | null;
  title?: string | null;
  status?: string | null;
  detected_at: string | Date;
  resolved_at?: string | Date | null;
}

export interface AlertRow {
  id: number | string;
  severity?: string | null;
  title?: string | null;
  status?: string | null;
  rule_type?: string | null;
  triggered_at: string | Date;
  resolved_at?: string | Date | null;
}

export interface RestartRow {
  id: number | string;
  restarted_at: string | Date;
  reason?: string | null;
  restart_type?: string | null;
  result?: string | null;
}

export interface TimelineInput {
  metrics?: MetricSample[];
  incidents?: IncidentRow[];
  alerts?: AlertRow[];
  restarts?: RestartRow[];
}

export interface TimelineOptions {
  /** Max events returned (after merge). Default 100. */
  limit?: number;
  /** Restrict to these kinds. Default: all. */
  kinds?: TimelineEventKind[];
  /** Minimum duration of a flat block-height run to count as a stall. Default 2 min. */
  minStallMs?: number;
  /** Heartbeats are downsampled to at most one per bucket. Default 5 min. */
  heartbeatBucketMs?: number;
}

export const DEFAULT_LIMIT = 100;
export const DEFAULT_MIN_STALL_MS = 2 * 60 * 1000;
export const DEFAULT_HEARTBEAT_BUCKET_MS = 5 * 60 * 1000;

export const ALL_KINDS: TimelineEventKind[] = ['heartbeat', 'stall', 'incident', 'alert', 'restart'];

/** Tie-break order for events sharing a timestamp: most actionable first. */
const KIND_PRIORITY: Record<TimelineEventKind, number> = {
  incident: 0,
  alert: 1,
  stall: 2,
  restart: 3,
  heartbeat: 4,
};

const MAX_TITLE_LEN = 200;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function toMillis(ts: string | Date): number {
  const ms = ts instanceof Date ? ts.getTime() : Date.parse(ts);
  return Number.isFinite(ms) ? ms : 0;
}

function toIso(ts: string | Date): string {
  return new Date(toMillis(ts)).toISOString();
}

/** Titles/reasons come from operator-controlled DB strings — cap length. */
function clip(text: string): string {
  return text.length > MAX_TITLE_LEN ? `${text.slice(0, MAX_TITLE_LEN - 1)}…` : text;
}

export function normalizeSeverity(raw: string | null | undefined): TimelineSeverity {
  const s = (raw || '').toLowerCase();
  if (s === 'critical') return 'critical';
  if (s === 'warning') return 'warning';
  return 'info';
}

function parseHeight(raw: number | string | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  const n = typeof raw === 'number' ? raw : parseInt(raw, 10);
  return Number.isFinite(n) ? n : null;
}

function formatDuration(ms: number): string {
  const minutes = Math.floor(ms / 60000);
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    return `${hours}h ${minutes % 60}m`;
  }
  if (minutes >= 1) return `${minutes}m`;
  return `${Math.floor(ms / 1000)}s`;
}

// ---------------------------------------------------------------------------
// Stall detection: runs of identical block_height across consecutive samples
// ---------------------------------------------------------------------------

export function detectStalls(
  samples: MetricSample[],
  minStallMs: number = DEFAULT_MIN_STALL_MS
): TimelineEvent[] {
  // Work on a time-ascending copy; samples with unparseable heights break runs.
  const sorted = [...samples].sort((a, b) => toMillis(a.collected_at) - toMillis(b.collected_at));

  const stalls: TimelineEvent[] = [];
  let runStart: MetricSample | null = null;
  let runEnd: MetricSample | null = null;
  let runHeight: number | null = null;

  const flush = () => {
    // A stall needs at least two samples — one sample proves nothing.
    if (runStart && runEnd && runStart !== runEnd && runHeight !== null) {
      const startMs = toMillis(runStart.collected_at);
      const durationMs = toMillis(runEnd.collected_at) - startMs;
      if (durationMs >= minStallMs) {
        stalls.push({
          id: `stall:${runHeight}:${startMs}`,
          kind: 'stall',
          timestamp: new Date(startMs).toISOString(),
          severity: durationMs >= 10 * 60 * 1000 ? 'critical' : 'warning',
          title: `Block height stalled at ${runHeight.toLocaleString('en-US')} for ${formatDuration(durationMs)}`,
          details: { blockHeight: runHeight, durationMs },
        });
      }
    }
    runStart = null;
    runEnd = null;
    runHeight = null;
  };

  for (const sample of sorted) {
    const height = parseHeight(sample.block_height);
    if (height === null) {
      flush();
      continue;
    }
    if (runHeight !== null && height === runHeight) {
      runEnd = sample;
    } else {
      flush();
      runStart = sample;
      runEnd = sample;
      runHeight = height;
    }
  }
  flush();

  return stalls;
}

// ---------------------------------------------------------------------------
// Per-source event conversion
// ---------------------------------------------------------------------------

export function heartbeatEvents(
  samples: MetricSample[],
  bucketMs: number = DEFAULT_HEARTBEAT_BUCKET_MS
): TimelineEvent[] {
  // Downsample to at most one heartbeat per bucket, keeping the most recent
  // sample in each. Sort desc first so the first hit per bucket wins.
  const sorted = [...samples].sort((a, b) => toMillis(b.collected_at) - toMillis(a.collected_at));
  const seen = new Set<number>();
  const events: TimelineEvent[] = [];

  for (const sample of sorted) {
    const ms = toMillis(sample.collected_at);
    const bucket = Math.floor(ms / bucketMs);
    if (seen.has(bucket)) continue;
    seen.add(bucket);

    const height = parseHeight(sample.block_height);
    events.push({
      id: `heartbeat:${ms}`,
      kind: 'heartbeat',
      timestamp: new Date(ms).toISOString(),
      severity: 'info',
      title: height !== null ? `Heartbeat — block ${height.toLocaleString('en-US')}` : 'Heartbeat',
      details: {
        blockHeight: height,
        peerCount: sample.peer_count ?? null,
        cpuPercent: sample.cpu_percent ?? null,
        memoryPercent: sample.memory_percent ?? null,
        diskPercent: sample.disk_percent ?? null,
      },
    });
  }

  return events;
}

export function incidentEvents(rows: IncidentRow[]): TimelineEvent[] {
  return rows.map((r) => ({
    id: `incident:${r.id}`,
    kind: 'incident' as const,
    timestamp: toIso(r.detected_at),
    severity: normalizeSeverity(r.severity),
    title: clip(r.title || r.type || 'Incident'),
    details: {
      type: r.type ?? null,
      status: r.status ?? null,
      resolvedAt: r.resolved_at ? toIso(r.resolved_at) : null,
    },
  }));
}

export function alertEvents(rows: AlertRow[]): TimelineEvent[] {
  return rows.map((r) => ({
    id: `alert:${r.id}`,
    kind: 'alert' as const,
    timestamp: toIso(r.triggered_at),
    severity: normalizeSeverity(r.severity),
    title: clip(r.title || 'Alert triggered'),
    details: {
      ruleType: r.rule_type ?? null,
      status: r.status ?? null,
      resolvedAt: r.resolved_at ? toIso(r.resolved_at) : null,
    },
  }));
}

export function restartEvents(rows: RestartRow[]): TimelineEvent[] {
  return rows.map((r) => {
    const result = (r.result || 'pending').toLowerCase();
    const severity: TimelineSeverity =
      result === 'failed' ? 'critical' : result === 'pending' ? 'warning' : 'info';
    const type = r.restart_type || 'soft';
    return {
      id: `restart:${r.id}`,
      kind: 'restart' as const,
      timestamp: toIso(r.restarted_at),
      severity,
      title: clip(`Node restart (${type}) — ${result}`),
      details: {
        reason: r.reason ?? null,
        restartType: type,
        result,
      },
    };
  });
}

// ---------------------------------------------------------------------------
// Merge + ordering
// ---------------------------------------------------------------------------

/** Newest first; ties broken by kind priority (most actionable first), then id. */
export function compareEvents(a: TimelineEvent, b: TimelineEvent): number {
  const diff = toMillis(b.timestamp) - toMillis(a.timestamp);
  if (diff !== 0) return diff;
  const prio = KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind];
  if (prio !== 0) return prio;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function mergeEvents(events: TimelineEvent[], options: TimelineOptions = {}): TimelineEvent[] {
  const { limit = DEFAULT_LIMIT, kinds = ALL_KINDS } = options;
  const allowed = new Set(kinds);
  return events
    .filter((e) => allowed.has(e.kind))
    .sort(compareEvents)
    .slice(0, Math.max(0, limit));
}

/**
 * Build the unified feed from raw source rows. This is the single entry point
 * used by the API route.
 */
export function buildTimeline(input: TimelineInput, options: TimelineOptions = {}): TimelineEvent[] {
  const {
    minStallMs = DEFAULT_MIN_STALL_MS,
    heartbeatBucketMs = DEFAULT_HEARTBEAT_BUCKET_MS,
  } = options;

  const metrics = input.metrics ?? [];
  const all: TimelineEvent[] = [
    ...heartbeatEvents(metrics, heartbeatBucketMs),
    ...detectStalls(metrics, minStallMs),
    ...incidentEvents(input.incidents ?? []),
    ...alertEvents(input.alerts ?? []),
    ...restartEvents(input.restarts ?? []),
  ];

  return mergeEvents(all, options);
}
