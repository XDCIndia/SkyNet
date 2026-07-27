/**
 * Issue #685 — Metric-ingest data-quality audit.
 *
 * Audits the ingestion pipeline's own output so SkyNet can catch in itself
 * exactly what it watches for in the fleet:
 *
 *   silent_node  — a previously-reporting active node stopped reporting
 *                  (no last_seen within a configurable window).
 *   metric_gap   — a node's node_metrics samples show an arrival gap larger
 *                  than gapMultiplier × the expected cadence.
 *   out_of_order — samples arrive out of order (block height or block time
 *                  regresses as collected_at advances), indicating clock
 *                  skew, replayed buffers or dual reporters.
 *   cardinality  — unbounded label growth (distinct node names / client
 *                  versions) approaches configured caps.
 *
 * Pure detectors are unit-tested without a DB; runIngestAudit() wires the
 * queries, persists findings to skynet.ingest_audit_findings (migration 190)
 * and fires deduped alerts into skynet.alerts (rule_type 'ingest_audit')
 * which auto-resolve when the condition clears.
 *
 * Knobs:
 *   INGEST_AUDIT_SILENT_WINDOW_MS    — silent-node window (default 15 min)
 *   INGEST_AUDIT_GAP_EXPECTED_MS     — expected metrics cadence (default 15 s)
 *   INGEST_AUDIT_GAP_MULTIPLIER      — gap flag multiplier (default 12)
 *   INGEST_AUDIT_OOO_MIN_COUNT       — min out-of-order samples to flag (default 3)
 *   INGEST_AUDIT_MAX_NODE_NAMES      — node-name cardinality cap (default 5000)
 *   INGEST_AUDIT_MAX_CLIENT_VERSIONS — client-version cardinality cap (default 500)
 */

export const INGEST_AUDIT_RULE_TYPE = 'ingest_audit';

export type AuditFindingKind = 'silent_node' | 'metric_gap' | 'out_of_order' | 'cardinality';
export type AuditSeverity = 'info' | 'warning' | 'critical';

export interface AuditFinding {
  kind: AuditFindingKind;
  severity: AuditSeverity;
  nodeId?: string;
  nodeName?: string;
  title: string;
  detail: string;
  meta?: Record<string, unknown>;
}

// =============================================================================
// Thresholds
// =============================================================================

export interface IngestAuditThresholds {
  silentWindowMs: number;
  gapExpectedMs: number;
  gapMultiplier: number;
  outOfOrderMinCount: number;
  nodeNameCap: number;
  clientVersionCap: number;
}

export const DEFAULT_AUDIT_THRESHOLDS: IngestAuditThresholds = {
  silentWindowMs: 15 * 60 * 1000,
  gapExpectedMs: 15 * 1000,
  gapMultiplier: 12,
  outOfOrderMinCount: 3,
  nodeNameCap: 5000,
  clientVersionCap: 500,
};

function envInt(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = parseInt(env[key] ?? '', 10);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

export function auditThresholdsFromEnv(env: NodeJS.ProcessEnv = process.env): IngestAuditThresholds {
  return {
    silentWindowMs: envInt(env, 'INGEST_AUDIT_SILENT_WINDOW_MS', DEFAULT_AUDIT_THRESHOLDS.silentWindowMs),
    gapExpectedMs: envInt(env, 'INGEST_AUDIT_GAP_EXPECTED_MS', DEFAULT_AUDIT_THRESHOLDS.gapExpectedMs),
    gapMultiplier: envInt(env, 'INGEST_AUDIT_GAP_MULTIPLIER', DEFAULT_AUDIT_THRESHOLDS.gapMultiplier),
    outOfOrderMinCount: envInt(env, 'INGEST_AUDIT_OOO_MIN_COUNT', DEFAULT_AUDIT_THRESHOLDS.outOfOrderMinCount),
    nodeNameCap: envInt(env, 'INGEST_AUDIT_MAX_NODE_NAMES', DEFAULT_AUDIT_THRESHOLDS.nodeNameCap),
    clientVersionCap: envInt(env, 'INGEST_AUDIT_MAX_CLIENT_VERSIONS', DEFAULT_AUDIT_THRESHOLDS.clientVersionCap),
  };
}

// =============================================================================
// Pure detectors
// =============================================================================

export interface NodeLivenessRow {
  nodeId: string;
  nodeName: string;
  isActive: boolean;
  /** ms epoch of the node's last seen/heartbeat; 0/NaN = never reported. */
  lastSeenMs: number;
}

/**
 * Active nodes that previously reported but have been silent for longer than
 * windowMs. Nodes that never reported (lastSeenMs falsy) are skipped — that
 * is a registration problem, not an ingestion regression.
 */
export function detectSilentNodes(
  rows: NodeLivenessRow[],
  windowMs: number,
  nowMs: number
): AuditFinding[] {
  const findings: AuditFinding[] = [];
  for (const row of rows) {
    if (!row.isActive || !row.lastSeenMs) continue;
    const silentMs = nowMs - row.lastSeenMs;
    if (silentMs <= windowMs) continue;
    findings.push({
      kind: 'silent_node',
      severity: silentMs > 4 * windowMs ? 'critical' : 'warning',
      nodeId: row.nodeId,
      nodeName: row.nodeName,
      title: `Node stopped reporting: ${row.nodeName}`,
      detail:
        `${row.nodeName} last reported ${Math.round(silentMs / 1000)}s ago ` +
        `(window ${Math.round(windowMs / 1000)}s). The node may be down, ` +
        `network-partitioned, or its ethstats reporter may have died.`,
      meta: { silentMs, windowMs, lastSeenAt: new Date(row.lastSeenMs).toISOString() },
    });
  }
  return findings;
}

/** One node_metrics sample, ascending collected_at order. */
export interface MetricSampleRow {
  collectedAtMs: number;
  blockHeight: number | null;
  /** ms epoch; null when the row carries no block timestamp. */
  blockTimeMs: number | null;
}

export interface MetricGap {
  startMs: number;
  endMs: number;
  gapMs: number;
}

/**
 * Arrival gaps in a node's sample stream: any interval between consecutive
 * samples larger than expectedMs × multiplier. Expects ascending input.
 */
export function detectMetricGaps(
  samples: MetricSampleRow[],
  expectedMs: number,
  multiplier: number
): MetricGap[] {
  const thresholdMs = expectedMs * multiplier;
  const gaps: MetricGap[] = [];
  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1];
    const cur = samples[i];
    if (!prev || !cur) continue;
    const gapMs = cur.collectedAtMs - prev.collectedAtMs;
    if (gapMs > thresholdMs) {
      gaps.push({ startMs: prev.collectedAtMs, endMs: cur.collectedAtMs, gapMs });
    }
  }
  return gaps;
}

export interface OutOfOrderReport {
  /** total regressions observed across the sample stream */
  count: number;
  heightRegressions: number;
  timeRegressions: number;
}

/**
 * Out-of-order arrival: block height or block time decreases while
 * collected_at advances (input must be ascending by collected_at).
 */
export function detectOutOfOrder(samples: MetricSampleRow[]): OutOfOrderReport {
  let heightRegressions = 0;
  let timeRegressions = 0;
  for (let i = 1; i < samples.length; i++) {
    const prev = samples[i - 1];
    const cur = samples[i];
    if (!prev || !cur) continue;
    if (prev.blockHeight !== null && cur.blockHeight !== null && cur.blockHeight < prev.blockHeight) {
      heightRegressions++;
    }
    if (prev.blockTimeMs !== null && cur.blockTimeMs !== null && cur.blockTimeMs < prev.blockTimeMs) {
      timeRegressions++;
    }
  }
  return { count: heightRegressions + timeRegressions, heightRegressions, timeRegressions };
}

/** Combine gap + out-of-order detection for one node's sample stream. */
export function findingsForNodeSamples(
  nodeId: string,
  nodeName: string,
  samples: MetricSampleRow[],
  thresholds: IngestAuditThresholds
): AuditFinding[] {
  const findings: AuditFinding[] = [];

  const gaps = detectMetricGaps(samples, thresholds.gapExpectedMs, thresholds.gapMultiplier);
  if (gaps.length > 0) {
    const worst = gaps.reduce((a, b) => (b.gapMs > a.gapMs ? b : a));
    findings.push({
      kind: 'metric_gap',
      severity: 'warning',
      nodeId,
      nodeName,
      title: `Metric ingest gaps: ${nodeName}`,
      detail:
        `${nodeName} shows ${gaps.length} gap(s) in metric arrival over the audit ` +
        `window; worst ${Math.round(worst.gapMs / 1000)}s between samples ` +
        `(expected ~${Math.round(thresholds.gapExpectedMs / 1000)}s cadence). ` +
        `Check the node's reporter, its connection to SkyNet, and ingest ` +
        `pipeline backpressure (see /network/ingest traces).`,
      meta: {
        gapCount: gaps.length,
        worstGapMs: worst.gapMs,
        worstGapStart: new Date(worst.startMs).toISOString(),
        worstGapEnd: new Date(worst.endMs).toISOString(),
      },
    });
  }

  const ooo = detectOutOfOrder(samples);
  if (ooo.count >= thresholds.outOfOrderMinCount) {
    findings.push({
      kind: 'out_of_order',
      severity: 'warning',
      nodeId,
      nodeName,
      title: `Out-of-order metric arrival: ${nodeName}`,
      detail:
        `${nodeName} delivered ${ooo.count} out-of-order sample(s) ` +
        `(${ooo.heightRegressions} block-height, ${ooo.timeRegressions} block-time ` +
        `regressions) in the audit window. Typical causes: node clock skew, ` +
        `replayed ethstats buffers, or two reporters using the same node name.`,
      meta: { ...ooo },
    });
  }

  return findings;
}

export interface CardinalitySnapshot {
  /** what is being counted, e.g. 'node_names' | 'client_versions' */
  label: string;
  distinctCount: number;
  cap: number;
}

/**
 * Cardinality guard: warns before unbounded label growth. info at >=50% of
 * the cap, warning at >=80%, critical at/above the cap.
 */
export function detectCardinality(snapshots: CardinalitySnapshot[]): AuditFinding[] {
  const findings: AuditFinding[] = [];
  for (const snap of snapshots) {
    if (snap.cap <= 0) continue;
    const ratio = snap.distinctCount / snap.cap;
    let severity: AuditSeverity | null = null;
    if (ratio >= 1) severity = 'critical';
    else if (ratio >= 0.8) severity = 'warning';
    else if (ratio >= 0.5) severity = 'info';
    if (!severity) continue;
    findings.push({
      kind: 'cardinality',
      severity,
      title: `Metric cardinality growth: ${snap.label}`,
      detail:
        `${snap.label} is at ${snap.distinctCount} distinct values ` +
        `(${Math.round(ratio * 100)}% of the ${snap.cap} cap). Unbounded label ` +
        `growth degrades metric storage and queries; investigate forged node ` +
        `names or client-version churn before the cap is hit.`,
      meta: { label: snap.label, distinctCount: snap.distinctCount, cap: snap.cap, ratio },
    });
  }
  return findings;
}

// =============================================================================
// DB orchestration
// =============================================================================

type QueryFn = (
  text: string,
  params?: unknown[]
) => Promise<{ rows: any[]; rowCount?: number | null }>;

function isMissingRelation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    ((error as { code?: string }).code === '42P01' ||
      String((error as { message?: string }).message ?? '').includes('does not exist'))
  );
}

export interface IngestAuditRunResult {
  checkedAt: string;
  findings: AuditFinding[];
  /** false when migration 190 is not applied (findings not persisted). */
  persisted: boolean;
  alertsFired: number;
  alertsResolved: number;
  thresholds: IngestAuditThresholds;
}

/** Normalize a DB epoch value (seconds or ms) to ms. */
function toMsEpoch(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 1e12 ? n * 1000 : n;
}

/**
 * Run one audit pass over the fleet: detect findings, persist them
 * (best-effort), fire deduped alerts and auto-resolve cleared ones.
 */
export async function runIngestAudit(
  queryFn: QueryFn,
  opts: {
    thresholds?: IngestAuditThresholds;
    nowMs?: number;
    /** metrics lookback window for gap / out-of-order detection (default 60). */
    lookbackMinutes?: number;
  } = {}
): Promise<IngestAuditRunResult> {
  const thresholds = opts.thresholds ?? auditThresholdsFromEnv();
  const nowMs = opts.nowMs ?? Date.now();
  const lookbackMinutes = opts.lookbackMinutes ?? 60;

  // ── 1. Silent nodes ─────────────────────────────────────────────────────────
  const nodesResult = await queryFn(
    `SELECT id AS node_id, name AS node_name, is_active,
            EXTRACT(EPOCH FROM last_seen) * 1000 AS last_seen_ms
       FROM skynet.nodes
      WHERE is_active = true`
  );
  const findings: AuditFinding[] = detectSilentNodes(
    nodesResult.rows.map((row) => ({
      nodeId: String(row.node_id),
      nodeName: String(row.node_name ?? ''),
      isActive: Boolean(row.is_active),
      lastSeenMs: Number(row.last_seen_ms) || 0,
    })),
    thresholds.silentWindowMs,
    nowMs
  );

  // ── 2. Metric gaps + out-of-order arrival ───────────────────────────────────
  const samplesResult = await queryFn(
    `SELECT m.node_id, n.name AS node_name,
            EXTRACT(EPOCH FROM m.collected_at) * 1000 AS collected_at_ms,
            m.block_height,
            m.block_time
       FROM skynet.node_metrics m
       JOIN skynet.nodes n ON n.id = m.node_id
      WHERE n.is_active = true
        AND m.collected_at > NOW() - ($1 || ' minutes')::interval
      ORDER BY m.node_id, m.collected_at ASC`,
    [String(lookbackMinutes)]
  );
  const byNode = new Map<string, { nodeName: string; samples: MetricSampleRow[] }>();
  for (const row of samplesResult.rows) {
    const nodeId = String(row.node_id);
    let entry = byNode.get(nodeId);
    if (!entry) {
      entry = { nodeName: String(row.node_name ?? ''), samples: [] };
      byNode.set(nodeId, entry);
    }
    const collectedAtMs = Number(row.collected_at_ms);
    if (!Number.isFinite(collectedAtMs)) continue;
    entry.samples.push({
      collectedAtMs,
      blockHeight: row.block_height === null ? null : Number(row.block_height),
      blockTimeMs: toMsEpoch(row.block_time),
    });
  }
  for (const [nodeId, { nodeName, samples }] of byNode) {
    findings.push(...findingsForNodeSamples(nodeId, nodeName, samples, thresholds));
  }

  // ── 3. Cardinality guards ───────────────────────────────────────────────────
  const cardinalityResult = await queryFn(
    `SELECT
       (SELECT COUNT(DISTINCT name) FROM skynet.nodes) AS node_names,
       (SELECT COUNT(DISTINCT client_version) FROM skynet.node_metrics
         WHERE client_version IS NOT NULL
           AND collected_at > NOW() - INTERVAL '24 hours') AS client_versions`
  );
  const cardRow = cardinalityResult.rows[0] ?? {};
  findings.push(
    ...detectCardinality([
      { label: 'node_names', distinctCount: Number(cardRow.node_names ?? 0), cap: thresholds.nodeNameCap },
      { label: 'client_versions', distinctCount: Number(cardRow.client_versions ?? 0), cap: thresholds.clientVersionCap },
    ])
  );

  // ── 4. Persist findings (optional — migration 190) ──────────────────────────
  let persisted = true;
  try {
    for (const finding of findings) {
      await queryFn(
        `INSERT INTO skynet.ingest_audit_findings
           (kind, severity, node_id, node_name, title, detail, meta)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          finding.kind,
          finding.severity,
          finding.nodeId ?? null,
          finding.nodeName ?? null,
          finding.title,
          finding.detail,
          JSON.stringify(finding.meta ?? {}),
        ]
      );
    }
  } catch (error) {
    if (!isMissingRelation(error)) throw error;
    persisted = false;
  }

  // ── 5. Fire deduped alerts + auto-resolve cleared ones ──────────────────────
  let alertsFired = 0;
  const activeFingerprints: string[] = [];
  for (const finding of findings) {
    const fingerprint = `${INGEST_AUDIT_RULE_TYPE}-${finding.kind}-${finding.nodeId ?? finding.meta?.label ?? 'fleet'}`;
    activeFingerprints.push(fingerprint);
    const existing = await queryFn(
      `SELECT id FROM skynet.alerts WHERE fingerprint = $1 AND status = 'active' LIMIT 1`,
      [fingerprint]
    );
    if (existing.rows.length > 0) continue;
    const ins = await queryFn(
      `INSERT INTO skynet.alerts
         (node_id, node_name, rule_type, severity, title, message, status, fingerprint, triggered_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, NOW())
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [
        finding.nodeId ?? null,
        finding.nodeName ?? null,
        INGEST_AUDIT_RULE_TYPE,
        finding.severity,
        finding.title,
        finding.detail,
        fingerprint,
      ]
    );
    if ((ins.rows?.length ?? 0) > 0) alertsFired++;
  }

  const resolved = await queryFn(
    `UPDATE skynet.alerts
        SET status = 'resolved', resolved_at = NOW()
      WHERE rule_type = $1 AND status = 'active'
        AND (fingerprint IS NULL OR fingerprint <> ALL($2::text[]))`,
    [INGEST_AUDIT_RULE_TYPE, activeFingerprints]
  );
  const alertsResolved = resolved.rowCount ?? 0;

  return {
    checkedAt: new Date(nowMs).toISOString(),
    findings,
    persisted,
    alertsFired,
    alertsResolved,
    thresholds,
  };
}
