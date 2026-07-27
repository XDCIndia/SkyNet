/**
 * Autonomous alert-investigation agent (#746).
 *
 * When an alert fires, this agent autonomously investigates it and produces
 * an evidence report with a probable root cause:
 *
 *   1. Evidence gathering — investigateAlert() collects the context around
 *      the firing: the alert row itself, the node's recent metric history
 *      (trend leading into the breach), other active alerts on the same node
 *      (correlated signals), and how often the same fingerprint fired
 *      recently (recurrence / flapping).
 *   2. Root-cause heuristics — analyzeInvestigation() runs a deterministic
 *      per-condition-type heuristic over that context and returns a probable
 *      cause, a confidence level and the evidence items that support it.
 *      Deterministic on purpose: same context → same report, so unattended
 *      investigations are auditable and safe to run on every firing.
 *   3. Report — buildInvestigationReport() renders a plain-text evidence
 *      report (what fired, probable cause, confidence, evidence list,
 *      recommended next steps) stored in skynet.alert_investigations
 *      (migration 172) and served by /api/v1/alerts/[id]/investigations.
 *
 * Auto-investigation (tryAutoInvestigateAlert) is triggered from the alert
 * engine's delivery stage on every newly-fired alert and is best-effort:
 * any failure (migration 172 not applied, DB hiccup) is logged and swallowed
 * so investigation can never break alert delivery.
 *
 * The pure helpers (trend, heuristics, report renderer) are DB-free so they
 * can be unit-tested; only the DB functions at the bottom touch pg.
 */

import { query } from './db';
import { logger } from './logger';

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

export const INVESTIGATION_STATUSES = ['completed', 'failed'] as const;
export type InvestigationStatus = (typeof INVESTIGATION_STATUSES)[number];

export const INVESTIGATION_CONFIDENCES = ['low', 'medium', 'high'] as const;
export type InvestigationConfidence = (typeof INVESTIGATION_CONFIDENCES)[number];

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** One machine-readable piece of evidence in an investigation. */
export interface EvidenceItem {
  /** Where the evidence came from, e.g. 'alert', 'metrics', 'correlation'. */
  source: string;
  /** One-line human summary, rendered into the report. */
  summary: string;
  /** Optional structured detail for API consumers. */
  detail?: Record<string, unknown>;
}

/** Row shape of skynet.alerts the investigator reads. */
export interface InvestigationAlert {
  id: number;
  rule_id: string | null;
  node_id: string | null;
  node_name: string | null;
  rule_type: string | null;
  severity: string;
  title: string;
  message: string | null;
  status: string;
  fingerprint: string | null;
  triggered_at: string;
  resolved_at: string | null;
  /** Rule name joined from skynet.alert_rules (null for synthetic rules). */
  rule_name?: string | null;
}

/** One metric sample from skynet.node_metrics (oldest → newest). */
export interface MetricHistoryPoint {
  collectedAt: string;
  blockHeight: number | null;
  peerCount: number | null;
  cpuPercent: number | null;
  memoryPercent: number | null;
  diskPercent: number | null;
}

/** Another alert active on the same node at investigation time. */
export interface CorrelatedAlert {
  id: number;
  ruleType: string | null;
  severity: string;
  title: string;
  triggeredAt: string;
}

/** Everything the heuristic engine sees. */
export interface InvestigationContext {
  alert: InvestigationAlert;
  /** Recent metric history for the alert's node (oldest first; [] when the
   *  alert is not node-scoped or no metrics exist). */
  metricHistory: MetricHistoryPoint[];
  /** Other active alerts on the same node (excluding this alert). */
  correlatedAlerts: CorrelatedAlert[];
  /** Times this exact fingerprint fired in the lookback window (incl. this). */
  recurrenceCount: number;
}

export interface AnalysisResult {
  probableCause: string;
  confidence: InvestigationConfidence;
  evidence: EvidenceItem[];
}

/** Row shape of skynet.alert_investigations. */
export interface AlertInvestigationRow {
  id: number;
  alert_id: number;
  status: InvestigationStatus;
  probable_cause: string | null;
  confidence: InvestigationConfidence;
  evidence: EvidenceItem[];
  report: string;
  triggered_by: 'auto' | 'manual';
  error: string | null;
  created_at: string;
  updated_at: string;
}

// ---------------------------------------------------------------------------
// Trend helper (pure)
// ---------------------------------------------------------------------------

export type Trend = 'rising' | 'falling' | 'stable' | 'insufficient_data';

/**
 * Coarse trend over a numeric series: compares the average of the first
 * third against the average of the last third. `epsilonPct` is the dead band
 * relative to the series' overall scale (max |value|, min 1) — differences
 * inside it count as stable.
 */
export function computeTrend(values: Array<number | null>, epsilonPct = 0.1): Trend {
  const nums = values.filter((v): v is number => v != null && Number.isFinite(v));
  if (nums.length < 3) return 'insufficient_data';

  const third = Math.max(1, Math.floor(nums.length / 3));
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const head = avg(nums.slice(0, third));
  const tail = avg(nums.slice(-third));

  const scale = Math.max(1, ...nums.map((v) => Math.abs(v)));
  const delta = tail - head;
  if (Math.abs(delta) <= scale * epsilonPct) return 'stable';
  return delta > 0 ? 'rising' : 'falling';
}

/** Latest non-null value of a series, or null. */
export function latestValue(values: Array<number | null>): number | null {
  for (let i = values.length - 1; i >= 0; i--) {
    const v = values[i];
    if (v != null && Number.isFinite(v)) return v;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Recommended next steps (pure)
// ---------------------------------------------------------------------------

/** Operator next steps per condition type — the report's action section. */
export function recommendedActions(ruleType: string | null): string[] {
  switch (ruleType) {
    case 'node_offline':
      return [
        'Check host/agent liveness (VM status, agent process, systemd unit).',
        'Review host logs around the last heartbeat for crashes or OOM kills.',
        'Verify network reachability between the agent and SkyNet ingestion.',
      ];
    case 'peer_count':
      return [
        'Check the node\'s P2P port reachability (30303/tcp) from outside.',
        'Inspect client logs for peer handshake failures or blacklisting.',
        'Compare against fleet-wide peer counts to rule out a network partition.',
      ];
    case 'sync_stall':
    case 'sync_behind':
      return [
        'Check disk headroom and I/O wait on the node.',
        'Verify the node still has healthy peers serving blocks.',
        'Review client logs for consensus or import errors; consider a client restart if the stall persists.',
      ];
    case 'disk_usage':
      return [
        'Identify the fastest-growing directories (chain data, logs).',
        'Prune or rotate logs; consider state pruning if the client supports it.',
        'Plan a disk resize before usage reaches 100%.',
      ];
    case 'cpu_usage':
    case 'memory_usage':
      return [
        'Profile the node process to find the hot path or leak.',
        'Check for coincident load (RPC traffic spikes, snapshots, compaction).',
        'Consider restarting the client or resizing the host if usage stays saturated.',
      ];
    case 'block_divergence':
      return [
        'Identify which client versions disagree at the divergent height.',
        'Compare block hashes against a trusted explorer.',
        'Treat as a potential consensus incident — escalate before restarting nodes.',
      ];
    default:
      return [
        'Review the evidence above and the alert rule configuration.',
        'Correlate with recent deployments or configuration changes.',
      ];
  }
}

// ---------------------------------------------------------------------------
// Root-cause heuristics (pure)
// ---------------------------------------------------------------------------

const HIGH_RESOURCE_PCT = 90;

function metricEvidence(history: MetricHistoryPoint[]): EvidenceItem[] {
  if (history.length === 0) return [];
  const first = history[0]!;
  const last = history[history.length - 1]!;
  const items: EvidenceItem[] = [
    {
      source: 'metrics',
      summary:
        `${history.length} metric sample(s) between ${first.collectedAt} and ${last.collectedAt}`,
      detail: { samples: history.length, from: first.collectedAt, to: last.collectedAt },
    },
  ];
  const series: Array<[string, Array<number | null>]> = [
    ['cpu', history.map((h) => h.cpuPercent)],
    ['memory', history.map((h) => h.memoryPercent)],
    ['disk', history.map((h) => h.diskPercent)],
    ['peers', history.map((h) => h.peerCount)],
    ['block height', history.map((h) => h.blockHeight)],
  ];
  for (const [label, values] of series) {
    const trend = computeTrend(values);
    const latest = latestValue(values);
    if (trend === 'insufficient_data' || latest == null) continue;
    items.push({
      source: 'metrics',
      summary: `${label} trend ${trend} (latest ${Math.round(latest * 10) / 10})`,
      detail: { metric: label, trend, latest },
    });
  }
  return items;
}

function baseEvidence(ctx: InvestigationContext): EvidenceItem[] {
  const { alert } = ctx;
  const items: EvidenceItem[] = [
    {
      source: 'alert',
      summary:
        `Alert "${alert.title}" fired at ${alert.triggered_at} ` +
        `(severity ${alert.severity}, type ${alert.rule_type ?? 'unknown'})`,
      detail: {
        alert_id: alert.id,
        severity: alert.severity,
        rule_type: alert.rule_type,
        fingerprint: alert.fingerprint,
      },
    },
  ];
  if (alert.message) {
    items.push({ source: 'alert', summary: `Alert detail: ${alert.message}` });
  }
  if (ctx.recurrenceCount > 1) {
    items.push({
      source: 'recurrence',
      summary:
        `Same fingerprint fired ${ctx.recurrenceCount} times in the last 7 days ` +
        `— recurring or flapping condition`,
      detail: { occurrences: ctx.recurrenceCount },
    });
  }
  for (const other of ctx.correlatedAlerts) {
    items.push({
      source: 'correlation',
      summary:
        `Correlated active alert on the same node: "${other.title}" ` +
        `(${other.ruleType ?? 'unknown'}, since ${other.triggeredAt})`,
      detail: { alert_id: other.id, rule_type: other.ruleType },
    });
  }
  return items;
}

/**
 * Deterministic root-cause heuristic over the gathered context. Returns a
 * probable cause, a confidence level, and the full evidence list (context
 * evidence + whatever the heuristic based its conclusion on).
 */
export function analyzeInvestigation(ctx: InvestigationContext): AnalysisResult {
  const evidence = [...baseEvidence(ctx), ...metricEvidence(ctx.metricHistory)];
  const ruleType = ctx.alert.rule_type;

  const correlated = new Set(ctx.correlatedAlerts.map((a) => a.ruleType));
  const latestCpu = latestValue(ctx.metricHistory.map((h) => h.cpuPercent));
  const latestMem = latestValue(ctx.metricHistory.map((h) => h.memoryPercent));
  const latestDisk = latestValue(ctx.metricHistory.map((h) => h.diskPercent));
  const latestPeers = latestValue(ctx.metricHistory.map((h) => h.peerCount));
  const heights = ctx.metricHistory.map((h) => h.blockHeight);
  const heightTrend = computeTrend(heights);

  const finish = (
    probableCause: string,
    confidence: InvestigationConfidence,
    extra?: EvidenceItem,
  ): AnalysisResult => {
    if (extra) evidence.push(extra);
    return { probableCause, confidence, evidence };
  };

  switch (ruleType) {
    case 'node_offline': {
      if (latestCpu != null && latestCpu >= HIGH_RESOURCE_PCT) {
        return finish(
          `Resource exhaustion preceding outage (CPU saturated at ${Math.round(latestCpu)}% in the last samples before heartbeats stopped)`,
          'medium',
        );
      }
      if (latestMem != null && latestMem >= HIGH_RESOURCE_PCT) {
        return finish(
          `Resource exhaustion preceding outage (memory at ${Math.round(latestMem)}% — likely OOM)`,
          'medium',
        );
      }
      if (latestDisk != null && latestDisk >= HIGH_RESOURCE_PCT) {
        return finish(
          `Disk pressure preceding outage (disk at ${Math.round(latestDisk)}% — client or agent may have crashed on write failure)`,
          'medium',
        );
      }
      return finish(
        'No resource saturation in the final samples — most likely a host/agent stop, network cut, or crash without metric warning signs',
        'low',
      );
    }

    case 'peer_count': {
      if (correlated.has('node_offline')) {
        return finish(
          'Node is also reported offline — the peer drop is likely a symptom of the outage, not a P2P problem',
          'high',
        );
      }
      return finish(
        latestPeers != null && latestPeers === 0
          ? 'All peers lost — check P2P port reachability and client networking; a fleet-wide drop would indicate a network partition'
          : 'Peer set shrank below threshold — likely local networking, NAT/firewall drift, or peers dropping this node',
        'low',
      );
    }

    case 'sync_stall':
    case 'sync_behind': {
      if (correlated.has('node_offline')) {
        return finish(
          'Node is also reported offline — sync cannot progress while the node is down',
          'high',
        );
      }
      if (latestDisk != null && latestDisk >= HIGH_RESOURCE_PCT) {
        return finish(
          `Disk pressure (${Math.round(latestDisk)}% used) — block import stalls when the node cannot write`,
          'medium',
        );
      }
      if (correlated.has('peer_count') || (latestPeers != null && latestPeers <= 2)) {
        return finish(
          'Peer starvation — too few peers to download blocks from',
          'medium',
        );
      }
      if (heightTrend === 'stable') {
        return finish(
          'Block height flat while the node stays online — client-side stall (consensus or import hang); check client logs',
          'medium',
        );
      }
      return finish(
        'Cause undetermined from metrics — node is behind but still making progress',
        'low',
      );
    }

    case 'disk_usage': {
      const trend = computeTrend(ctx.metricHistory.map((h) => h.diskPercent));
      if (trend === 'rising') {
        return finish(
          'Sustained disk growth (chain data or logs) — not a momentary spike; capacity action needed',
          'high',
        );
      }
      return finish(
        'Disk usage crossed the threshold without a clear rising trend — check for one-off writers (snapshots, log bursts)',
        'medium',
      );
    }

    case 'cpu_usage':
    case 'memory_usage': {
      const key = ruleType === 'cpu_usage' ? 'cpuPercent' : 'memoryPercent';
      const trend = computeTrend(ctx.metricHistory.map((h) => h[key]));
      if (trend === 'rising') {
        return finish(
          `Sustained ${ruleType === 'cpu_usage' ? 'CPU' : 'memory'} growth — looks like load build-up or a leak rather than a spike`,
          'high',
        );
      }
      return finish(
        'Transient saturation — correlate with RPC traffic, snapshots, or compaction windows',
        'medium',
      );
    }

    case 'block_divergence':
      return finish(
        'Fleet disagreement on block hash at the same height — potential consensus split or client-version bug; compare hashes with a trusted explorer',
        'medium',
      );

    default:
      return finish(
        'No specific heuristic for this alert type — review the evidence above',
        'low',
      );
  }
}

// ---------------------------------------------------------------------------
// Report renderer (pure)
// ---------------------------------------------------------------------------

const CONFIDENCE_LABEL: Record<InvestigationConfidence, string> = {
  high: 'HIGH',
  medium: 'MEDIUM',
  low: 'LOW',
};

/**
 * Render the plain-text evidence report stored on the investigation row.
 * Deterministic: same context → same report.
 */
export function buildInvestigationReport(
  ctx: InvestigationContext,
  analysis: AnalysisResult,
): string {
  const { alert } = ctx;
  const nodeLabel = alert.node_name ?? alert.node_id ?? 'fleet (not node-scoped)';

  const lines: string[] = [
    `Alert investigation report — alert #${alert.id}`,
    '',
    `- Alert: ${alert.title}`,
    `- Type: ${alert.rule_type ?? 'unknown'} | Severity: ${alert.severity}`,
    `- Scope: ${nodeLabel}`,
    `- Fired: ${alert.triggered_at}`,
    `- Status at investigation: ${alert.status}`,
    '',
    `Probable cause (confidence: ${CONFIDENCE_LABEL[analysis.confidence]}):`,
    analysis.probableCause,
    '',
    'Evidence:',
  ];

  if (analysis.evidence.length === 0) {
    lines.push('- (no evidence gathered)');
  } else {
    for (const item of analysis.evidence) {
      lines.push(`- [${item.source}] ${item.summary}`);
    }
  }

  lines.push('', 'Recommended next steps:');
  for (const action of recommendedActions(alert.rule_type)) {
    lines.push(`- ${action}`);
  }

  lines.push(
    '',
    'Generated autonomously by the SkyNet alert-investigation agent (#746).',
  );

  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// DB-backed operations
// ---------------------------------------------------------------------------

async function getAlertById(alertId: number): Promise<InvestigationAlert | null> {
  const result = await query<InvestigationAlert>(
    `SELECT a.id, a.rule_id, a.node_id, a.node_name, a.rule_type, a.severity,
            a.title, a.message, a.status, a.fingerprint, a.triggered_at,
            a.resolved_at, ar.name AS rule_name
       FROM skynet.alerts a
       LEFT JOIN skynet.alert_rules ar ON a.rule_id = ar.id
      WHERE a.id = $1`,
    [alertId],
  );
  return result.rows[0] ?? null;
}

async function getMetricHistory(
  nodeId: string,
  triggeredAt: string,
): Promise<MetricHistoryPoint[]> {
  // The 2 hours leading into the firing, oldest first — enough to see the
  // trend that preceded the breach without scanning the whole table.
  const result = await query(
    `SELECT collected_at, block_height, peer_count, cpu_percent,
            memory_percent, disk_percent
       FROM skynet.node_metrics
      WHERE node_id = $1
        AND collected_at BETWEEN $2::timestamptz - INTERVAL '2 hours'
                             AND $2::timestamptz + INTERVAL '5 minutes'
      ORDER BY collected_at ASC
      LIMIT 120`,
    [nodeId, triggeredAt],
  ).catch(() => ({ rows: [] as any[] }));
  return result.rows.map((r: any) => ({
    collectedAt: new Date(r.collected_at).toISOString(),
    blockHeight: r.block_height != null ? Number(r.block_height) : null,
    peerCount: r.peer_count != null ? Number(r.peer_count) : null,
    cpuPercent: r.cpu_percent != null ? Number(r.cpu_percent) : null,
    memoryPercent: r.memory_percent != null ? Number(r.memory_percent) : null,
    diskPercent: r.disk_percent != null ? Number(r.disk_percent) : null,
  }));
}

async function getCorrelatedAlerts(
  alertId: number,
  nodeId: string,
): Promise<CorrelatedAlert[]> {
  const result = await query(
    `SELECT id, rule_type, severity, title, triggered_at
       FROM skynet.alerts
      WHERE node_id = $1
        AND id <> $2
        AND status = 'active'
      ORDER BY triggered_at DESC
      LIMIT 10`,
    [nodeId, alertId],
  ).catch(() => ({ rows: [] as any[] }));
  return result.rows.map((r: any) => ({
    id: Number(r.id),
    ruleType: r.rule_type ?? null,
    severity: r.severity,
    title: r.title,
    triggeredAt: new Date(r.triggered_at).toISOString(),
  }));
}

async function getRecurrenceCount(
  fingerprint: string | null,
  alertId: number,
): Promise<number> {
  if (!fingerprint) return 1;
  const result = await query(
    `SELECT COUNT(*)::int AS n
       FROM skynet.alerts
      WHERE fingerprint = $1
        AND triggered_at > NOW() - INTERVAL '7 days'`,
    [fingerprint],
  ).catch(() => ({ rows: [{ n: 1 }] as any[] }));
  return Math.max(1, Number(result.rows[0]?.n ?? 1));
}

/** Gather the full investigation context for an alert. */
export async function gatherInvestigationContext(
  alert: InvestigationAlert,
): Promise<InvestigationContext> {
  const [metricHistory, correlatedAlerts, recurrenceCount] = await Promise.all([
    alert.node_id
      ? getMetricHistory(alert.node_id, alert.triggered_at)
      : Promise.resolve([]),
    alert.node_id
      ? getCorrelatedAlerts(alert.id, alert.node_id)
      : Promise.resolve([]),
    getRecurrenceCount(alert.fingerprint, alert.id),
  ]);
  return { alert, metricHistory, correlatedAlerts, recurrenceCount };
}

/**
 * Investigate an alert and store the evidence report. `triggeredBy` is
 * 'auto' when run on alert firing, 'manual' when re-run via the API.
 * Throws when the alert does not exist.
 */
export async function investigateAlert(
  alertId: number,
  opts: { triggeredBy?: 'auto' | 'manual' } = {},
): Promise<AlertInvestigationRow> {
  const alert = await getAlertById(alertId);
  if (!alert) throw new Error(`alert ${alertId} not found`);

  const triggeredBy = opts.triggeredBy ?? 'manual';

  try {
    const ctx = await gatherInvestigationContext(alert);
    const analysis = analyzeInvestigation(ctx);
    const report = buildInvestigationReport(ctx, analysis);

    const result = await query<AlertInvestigationRow>(
      `INSERT INTO skynet.alert_investigations
         (alert_id, status, probable_cause, confidence, evidence, report, triggered_by)
       VALUES ($1, 'completed', $2, $3, $4, $5, $6)
       RETURNING *`,
      [
        alertId,
        analysis.probableCause,
        analysis.confidence,
        JSON.stringify(analysis.evidence),
        report,
        triggeredBy,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error('failed to store investigation');
    return row;
  } catch (err) {
    // Keep an auditable failure row — a silent gap would look like the agent
    // never ran. Best-effort: if the insert itself fails (e.g. migration 172
    // not applied) the error propagates to the caller.
    const message = err instanceof Error ? err.message : String(err);
    const result = await query<AlertInvestigationRow>(
      `INSERT INTO skynet.alert_investigations
         (alert_id, status, confidence, triggered_by, error)
       VALUES ($1, 'failed', 'low', $2, $3)
       RETURNING *`,
      [alertId, triggeredBy, message],
    );
    const row = result.rows[0];
    if (!row) throw err;
    return row;
  }
}

/** List investigations for an alert, newest first. */
export async function listInvestigations(alertId: number): Promise<AlertInvestigationRow[]> {
  const result = await query<AlertInvestigationRow>(
    `SELECT id, alert_id, status, probable_cause, confidence, evidence,
            report, triggered_by, error, created_at, updated_at
       FROM skynet.alert_investigations
      WHERE alert_id = $1
      ORDER BY created_at DESC, id DESC`,
    [alertId],
  );
  return result.rows;
}

async function hasInvestigation(alertId: number): Promise<boolean> {
  const result = await query(
    `SELECT 1 FROM skynet.alert_investigations WHERE alert_id = $1 LIMIT 1`,
    [alertId],
  );
  return result.rows.length > 0;
}

/**
 * Auto-investigation trigger for newly-fired alerts (#746). One
 * investigation per alert (the manual API path allows re-runs). Best-effort:
 * any failure — migration 172 not applied, DB hiccup — is logged and
 * swallowed so investigation can never break alert delivery.
 */
export async function tryAutoInvestigateAlert(alertId: number): Promise<void> {
  try {
    if (await hasInvestigation(alertId)) return;
    const row = await investigateAlert(alertId, { triggeredBy: 'auto' });
    logger.info('[AlertInvestigator] investigation completed', {
      alertId,
      investigationId: row.id,
      status: row.status,
      confidence: row.confidence,
    });
  } catch (err) {
    logger.warn('[AlertInvestigator] auto-investigation failed (non-fatal)', {
      alertId,
      error: String(err),
    });
  }
}
