/**
 * Alert clustering + probable-origin ranking (#749) — AIOps noise reduction.
 *
 * When several alerts fire together (a fleet-wide storm), paging per alert
 * trains operators to ignore the channel. This module correlates simultaneous
 * alerts into ONE grouped incident (skynet.alert_clusters, migration 173):
 *
 *   1. Assignment — assignAlertToCluster() is called from the alert engine's
 *      delivery stage before any channel fan-out. The firing alert joins the
 *      active cluster whose signature is most similar (weighted Jaccard over
 *      rule types + node attributes), or opens a new one when nothing matches.
 *      Only a NEWLY opened cluster notifies; alerts joining an existing
 *      cluster stay visible in the UI but their channel delivery is
 *      suppressed by the engine.
 *   2. Probable-origin ranking — rankProbableOrigins() scores every member
 *      0..1 so the dashboard can show "most likely origin first". The
 *      heuristic is deterministic (auditable, ML-style): earliness in the
 *      storm, severity, and learned priors from past clusters where an
 *      operator confirmed the origin (feedback loop below). Clusters marked
 *      'false_positive' are excluded from the learning history.
 *   3. Feedback — recordClusterFeedback() stores the operator-confirmed
 *      origin node + outcome (migration 173 columns) so future rankings
 *      improve: nodes/rule-types that were confirmed origins in the past get
 *      a higher prior next time.
 *   4. Lifecycle — sweepResolvedClusters() resolves a cluster once every
 *      member alert has resolved (called at the end of each engine run).
 *
 * Degradation: when migration 173 is not applied (or clustering is disabled
 * via ALERT_CLUSTERING_ENABLED=false) every public DB function fails soft —
 * assignAlertToCluster returns null and the engine falls back to legacy
 * per-alert delivery. Clustering can never break alert delivery.
 *
 * The pure helpers (signature, similarity, ranking) are DB-free so they can
 * be unit-tested; only the functions at the bottom touch pg.
 */

import { query, queryAll } from './db';
import { logger } from './logger';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface ClusteringConfig {
  /** Master switch — false = engine falls back to per-alert delivery. */
  enabled: boolean;
  /** Two alerts within this many minutes can share a grouped incident. */
  windowMinutes: number;
  /** Minimum signature similarity (0..1) for an alert to join a cluster. */
  similarityThreshold: number;
}

function envInt(name: string, fallback: number): number {
  const v = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

function envFloat(name: string, fallback: number): number {
  const v = Number.parseFloat(process.env[name] || '');
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

export function getClusteringConfig(): ClusteringConfig {
  return {
    enabled: (process.env.ALERT_CLUSTERING_ENABLED || 'true').toLowerCase() !== 'false',
    windowMinutes: envInt('ALERT_CLUSTER_WINDOW_MINUTES', 15),
    similarityThreshold: envFloat('ALERT_CLUSTER_SIMILARITY_THRESHOLD', 0.4),
  };
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ClusterSeverity = 'critical' | 'warning' | 'info';

/** Attributes of one firing alert used for signature matching + ranking. */
export interface ClusterMemberSignal {
  alertId: number;
  nodeId: string | null;
  nodeName: string;
  ruleType: string;
  severity: ClusterSeverity;
  firedAt: Date;
  network?: string | null;
  country?: string | null;
  clientType?: string | null;
  role?: string | null;
}

/**
 * Similarity signature stored in alert_clusters.metadata. All arrays hold
 * unique values; matching is set-overlap based (weighted Jaccard).
 */
export interface ClusterSignature {
  ruleTypes: string[];
  memberKeys: string[];
  networks: string[];
  countries: string[];
  clientTypes: string[];
  roles: string[];
}

/** Learned priors from past clusters with operator feedback. */
export interface OriginHistory {
  /** Per node: times confirmed origin / times member of a confirmed cluster. */
  nodeStats: Record<string, { origins: number; memberships: number }>;
  /** Per rule type: times the confirmed origin carried it / appearances. */
  ruleTypeStats: Record<string, { origins: number; appearances: number }>;
}

export interface OriginRanking {
  alertId: number;
  nodeId: string | null;
  nodeName: string;
  /** 0..1, higher = more probable origin. */
  score: number;
  reasons: string[];
}

export interface ClusterAssignment {
  clusterId: number;
  /** True when this alert OPENED the cluster (caller notifies once). */
  openedNew: boolean;
  /** Notification title/description for the grouped incident. */
  title: string;
  memberCount: number;
}

export const CLUSTER_FEEDBACK_OUTCOMES = ['confirmed', 'false_positive'] as const;
export type ClusterFeedbackOutcome = (typeof CLUSTER_FEEDBACK_OUTCOMES)[number];

// ---------------------------------------------------------------------------
// Pure helpers — severity, window buckets, signatures
// ---------------------------------------------------------------------------

const SEVERITY_RANK: Record<string, number> = { critical: 2, warning: 1, info: 0 };

export function severityRank(severity: string): number {
  return SEVERITY_RANK[severity] ?? 0;
}

/** Highest severity in the list ('info' for an empty list). */
export function highestSeverity(severities: string[]): ClusterSeverity {
  let best: ClusterSeverity = 'info';
  for (const s of severities) {
    if (severityRank(s) > severityRank(best)) best = s as ClusterSeverity;
  }
  return best;
}

/** Start of the tumbling window bucket containing `date`. */
export function windowBucketStart(date: Date, windowMinutes: number): Date {
  const ms = Math.max(1, windowMinutes) * 60_000;
  return new Date(Math.floor(date.getTime() / ms) * ms);
}

/**
 * Idempotency key for cluster creation: dominant rule type + window bucket.
 * Two racing workers cannot open duplicate clusters for the same storm —
 * the unique index on cluster_key forces the loser to join instead.
 */
export function computeClusterKey(
  dominantType: string,
  date: Date,
  windowMinutes: number
): string {
  return `${dominantType}:${windowBucketStart(date, windowMinutes).toISOString()}`;
}

/** Most frequent rule type (ties broken by first appearance). */
export function dominantRuleType(ruleTypes: string[]): string {
  const counts = new Map<string, number>();
  let best = '';
  let bestCount = 0;
  for (const t of ruleTypes) {
    const n = (counts.get(t) ?? 0) + 1;
    counts.set(t, n);
    if (n > bestCount) {
      best = t;
      bestCount = n;
    }
  }
  return best;
}

function uniqPush(arr: string[], value: string | null | undefined): void {
  if (value && !arr.includes(value)) arr.push(value);
}

/** Build the similarity signature from the current member signals. */
export function buildSignature(members: ClusterMemberSignal[]): ClusterSignature {
  const sig: ClusterSignature = {
    ruleTypes: [],
    memberKeys: [],
    networks: [],
    countries: [],
    clientTypes: [],
    roles: [],
  };
  for (const m of members) {
    uniqPush(sig.ruleTypes, m.ruleType);
    uniqPush(sig.memberKeys, m.nodeId ?? m.nodeName);
    uniqPush(sig.networks, m.network);
    uniqPush(sig.countries, m.country);
    uniqPush(sig.clientTypes, m.clientType);
    uniqPush(sig.roles, m.role);
  }
  return sig;
}

function jaccard(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const v of setA) if (setB.has(v)) intersection++;
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 1 : intersection / union;
}

/**
 * Weighted Jaccard similarity between two signatures (0..1). Rule-type
 * overlap dominates — a storm of the same rule across different nodes is
 * exactly the correlation we want — while node-attribute overlap (same
 * network/country/client/role) breaks ties between concurrent clusters.
 * memberKeys is deliberately NOT compared: an incoming alert's node is by
 * definition not yet a member of the cluster it may join.
 */
export function signatureSimilarity(a: ClusterSignature, b: ClusterSignature): number {
  const score =
    0.55 * jaccard(a.ruleTypes, b.ruleTypes) +
    0.10 * jaccard(a.networks, b.networks) +
    0.15 * jaccard(a.countries, b.countries) +
    0.10 * jaccard(a.clientTypes, b.clientTypes) +
    0.10 * jaccard(a.roles, b.roles);
  return Math.round(score * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// Pure helpers — probable-origin ranking
// ---------------------------------------------------------------------------

function minutesBetween(earlier: Date, later: Date): number {
  return Math.round(((later.getTime() - earlier.getTime()) / 60_000) * 10) / 10;
}

/**
 * Rank cluster members by probable origin (deterministic heuristic).
 *
 * Weighted signals, each normalized 0..1:
 *   - earliness  (0.35): the origin usually fires first in a storm; the
 *     earliest member scores 1, decaying linearly across the cluster's span.
 *   - severity   (0.25): the root cause typically pages harder than its
 *     downstream symptoms (critical 1.0 / warning 0.6 / info 0.3).
 *   - node prior (0.25): learned — fraction of past confirmed clusters in
 *     which this node was the confirmed origin (Laplace-smoothed).
 *   - rule prior (0.15): learned — fraction of past confirmed clusters in
 *     which the confirmed origin carried this rule type (Laplace-smoothed).
 *
 * With no feedback history the learned priors sit at the neutral 0.5, so
 * cold-start ranking is purely earliness + severity.
 */
export function rankProbableOrigins(
  members: ClusterMemberSignal[],
  history: OriginHistory = { nodeStats: {}, ruleTypeStats: {} }
): OriginRanking[] {
  if (members.length === 0) return [];

  const sorted = [...members].sort((a, b) => a.firedAt.getTime() - b.firedAt.getTime());
  const firstAt = sorted[0]!.firedAt.getTime();
  const lastAt = sorted[sorted.length - 1]!.firedAt.getTime();
  const spanMs = Math.max(1, lastAt - firstAt);

  const severityScore: Record<string, number> = { critical: 1, warning: 0.6, info: 0.3 };

  const rankings = sorted.map((m, idx) => {
    const reasons: string[] = [];

    const earliness = 1 - (m.firedAt.getTime() - firstAt) / spanMs;
    if (idx === 0 && members.length > 1) {
      reasons.push(`fired first in this cluster (${minutesBetween(m.firedAt, sorted[sorted.length - 1]!.firedAt)}m before the latest member)`);
    } else if (idx > 0) {
      reasons.push(`fired ${minutesBetween(sorted[0]!.firedAt, m.firedAt)}m after the first member`);
    }

    const sev = severityScore[m.severity] ?? 0.3;
    if (m.severity === 'critical') reasons.push('critical severity');

    let nodePrior = 0.5;
    const nodeKey = m.nodeId ?? m.nodeName;
    const ns = history.nodeStats[nodeKey];
    if (ns && ns.memberships > 0) {
      nodePrior = (ns.origins + 1) / (ns.memberships + 2);
      if (ns.origins > 0) {
        reasons.push(`confirmed origin in ${ns.origins} of ${ns.memberships} past grouped incidents`);
      }
    }

    let rulePrior = 0.5;
    const rs = history.ruleTypeStats[m.ruleType];
    if (rs && rs.appearances > 0) {
      rulePrior = (rs.origins + 1) / (rs.appearances + 2);
      if (rs.origins > 0) {
        const pct = Math.round((rs.origins / rs.appearances) * 100);
        reasons.push(`rule type '${m.ruleType}' was the confirmed origin in ${pct}% of past grouped incidents`);
      }
    }

    const score =
      0.35 * earliness +
      0.25 * sev +
      0.25 * nodePrior +
      0.15 * rulePrior;

    return {
      alertId: m.alertId,
      nodeId: m.nodeId,
      nodeName: m.nodeName,
      score: Math.round(score * 1000) / 1000,
      reasons,
    };
  });

  return rankings.sort((a, b) => b.score - a.score);
}

// ---------------------------------------------------------------------------
// DB layer — assignment, ranking refresh, feedback, lifecycle
// ---------------------------------------------------------------------------

/** pg error code for "relation does not exist" — migration 173 not applied. */
function isUndefinedTableError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '42P01';
}

let warnedMissingTables = false;

function warnMissingTablesOnce(): void {
  if (warnedMissingTables) return;
  warnedMissingTables = true;
  logger.warn('[AlertClustering] clustering tables missing (migration 173 not applied) — falling back to per-alert delivery');
}

/** Best-effort node-attribute enrichment for signature matching. */
async function loadNodeAttributes(nodeId: string | null): Promise<Pick<ClusterMemberSignal, 'network' | 'country' | 'clientType' | 'role'>> {
  if (!nodeId) return {};
  try {
    const rows = await queryAll(
      `SELECT network, location_country, client_type, role FROM skynet.nodes WHERE id = $1`,
      [nodeId]
    );
    const r = rows[0];
    if (!r) return {};
    return {
      network: r.network ?? null,
      country: r.location_country ?? null,
      clientType: r.client_type ?? null,
      role: r.role ?? null,
    };
  } catch {
    return {}; // enrichment is best-effort — never block assignment
  }
}

interface ClusterRow {
  id: number;
  cluster_key: string;
  title: string;
  severity: string;
  rule_types: string[];
  metadata: { signature?: ClusterSignature } & Record<string, unknown>;
}

async function loadActiveClusters(windowMinutes: number): Promise<ClusterRow[]> {
  return queryAll(
    `SELECT id, cluster_key, title, severity, rule_types, metadata
       FROM skynet.alert_clusters
      WHERE status = 'active'
        AND last_alert_at > NOW() - make_interval(mins => $1)
      ORDER BY last_alert_at DESC`,
    [windowMinutes]
  );
}

interface MemberRow {
  alert_id: number;
  node_id: string | null;
  node_name: string | null;
  rule_type: string | null;
  severity: string | null;
  added_at: string;
  triggered_at: string | null;
}

async function loadClusterMembers(clusterId: number): Promise<MemberRow[]> {
  return queryAll(
    `SELECT m.alert_id, m.node_id, m.node_name, m.rule_type, m.severity,
            m.added_at, a.triggered_at
       FROM skynet.alert_cluster_members m
       LEFT JOIN skynet.alerts a ON a.id = m.alert_id
      WHERE m.cluster_id = $1
      ORDER BY m.added_at ASC`,
    [clusterId]
  );
}

/** Learned priors from past clusters with operator feedback (excludes false positives). */
export async function loadOriginHistory(): Promise<OriginHistory> {
  const history: OriginHistory = { nodeStats: {}, ruleTypeStats: {} };
  const rows = await queryAll(
    `SELECT c.confirmed_origin_node_id, m.node_id, m.rule_type
       FROM skynet.alert_clusters c
       JOIN skynet.alert_cluster_members m ON m.cluster_id = c.id
      WHERE c.feedback_outcome = 'confirmed'`
  );
  for (const r of rows) {
    const nodeKey = r.node_id ?? 'unknown';
    const ns = (history.nodeStats[nodeKey] ??= { origins: 0, memberships: 0 });
    ns.memberships++;
    if (r.confirmed_origin_node_id && r.node_id === r.confirmed_origin_node_id) ns.origins++;

    if (r.rule_type) {
      const rs = (history.ruleTypeStats[r.rule_type] ??= { origins: 0, appearances: 0 });
      rs.appearances++;
      if (r.confirmed_origin_node_id && r.node_id === r.confirmed_origin_node_id) rs.origins++;
    }
  }
  return history;
}

/** Recompute origin scores for every member of a cluster. Best-effort. */
export async function refreshClusterRanking(clusterId: number): Promise<void> {
  const members = await loadClusterMembers(clusterId);
  if (members.length === 0) return;
  const history = await loadOriginHistory().catch(() => ({ nodeStats: {}, ruleTypeStats: {} } as OriginHistory));
  const signals: ClusterMemberSignal[] = members.map((m) => ({
    alertId: m.alert_id,
    nodeId: m.node_id,
    nodeName: m.node_name ?? 'unknown',
    ruleType: m.rule_type ?? 'unknown',
    severity: (m.severity as ClusterSeverity) ?? 'warning',
    firedAt: new Date(m.triggered_at ?? m.added_at),
  }));
  const rankings = rankProbableOrigins(signals, history);
  const byAlert = new Map(rankings.map((r) => [r.alertId, r]));
  for (const s of signals) {
    const r = byAlert.get(s.alertId)!;
    await query(
      `UPDATE skynet.alert_cluster_members
          SET origin_score = $2, origin_reasons = $3::jsonb
        WHERE cluster_id = $1 AND alert_id = $4`,
      [clusterId, r.score, JSON.stringify(r.reasons), s.alertId]
    );
  }
}

/**
 * Assign a firing alert to a grouped incident. Returns null when clustering
 * is disabled or migration 173 is not applied — the engine then falls back
 * to per-alert delivery. Never throws: clustering can never break delivery.
 */
export async function assignAlertToCluster(
  alertId: number,
  rule: { name: string; conditionType: string; severity: ClusterSeverity },
  node: { nodeId: string | null; nodeName: string }
): Promise<ClusterAssignment | null> {
  const cfg = getClusteringConfig();
  if (!cfg.enabled) return null;

  const now = new Date();
  try {
    const attrs = await loadNodeAttributes(node.nodeId);
    const signal: ClusterMemberSignal = {
      alertId,
      nodeId: node.nodeId,
      nodeName: node.nodeName,
      ruleType: rule.conditionType,
      severity: rule.severity,
      firedAt: now,
      ...attrs,
    };
    const candidateSig = buildSignature([signal]);

    // Find the most-similar active cluster inside the correlation window.
    const active = await loadActiveClusters(cfg.windowMinutes);
    let best: ClusterRow | null = null;
    let bestScore = 0;
    for (const c of active) {
      const sig = c.metadata?.signature;
      if (!sig) continue;
      const score = signatureSimilarity(candidateSig, sig);
      if (score > bestScore) {
        best = c;
        bestScore = score;
      }
    }

    if (best && bestScore >= cfg.similarityThreshold) {
      // Join the existing grouped incident. Idempotent: an alert already
      // assigned (redelivery) keeps its original cluster and simply does not
      // notify again.
      const inserted = await queryAll(
        `INSERT INTO skynet.alert_cluster_members
           (cluster_id, alert_id, node_id, node_name, rule_type, severity)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (alert_id) DO NOTHING
         RETURNING alert_id`,
        [best.id, alertId, node.nodeId, node.nodeName, rule.conditionType, rule.severity]
      );
      if (inserted.length === 0) {
        const existing = await queryAll(
          `SELECT cluster_id FROM skynet.alert_cluster_members WHERE alert_id = $1`,
          [alertId]
        );
        if (existing.length > 0) {
          return { clusterId: existing[0]!.cluster_id, openedNew: false, title: best.title, memberCount: 0 };
        }
      }
      const members = await loadClusterMembers(best.id);
      const mergedSig = buildSignature([
        ...members.map((m) => ({
          alertId: m.alert_id,
          nodeId: m.node_id,
          nodeName: m.node_name ?? 'unknown',
          ruleType: m.rule_type ?? 'unknown',
          severity: (m.severity as ClusterSeverity) ?? 'warning',
          firedAt: new Date(m.triggered_at ?? m.added_at),
        })),
        signal,
      ]);
      const severity = highestSeverity([best.severity, rule.severity]);
      const ruleTypes = Array.from(new Set([...(best.rule_types ?? []), rule.conditionType]));
      const title = `Grouped incident: ${rule.name} (+${Math.max(0, members.length - 1)} related)`;
      await query(
        `UPDATE skynet.alert_clusters
            SET severity = $2, rule_types = $3, last_alert_at = NOW(),
                title = $4, metadata = $5::jsonb
          WHERE id = $1`,
        [best.id, severity, ruleTypes, title, JSON.stringify({ ...best.metadata, signature: mergedSig })]
      );
      await refreshClusterRanking(best.id).catch(() => {});
      return { clusterId: best.id, openedNew: false, title, memberCount: members.length };
    }

    // No matching cluster — open a new grouped incident. The unique
    // cluster_key makes this race-safe: the loser of a concurrent insert
    // joins the winner's cluster instead of duplicating the storm.
    const clusterKey = computeClusterKey(rule.conditionType, now, cfg.windowMinutes);
    const title = `Grouped incident: ${rule.name}`;
    const created = await queryAll(
      `INSERT INTO skynet.alert_clusters (cluster_key, title, severity, rule_types, metadata)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (cluster_key) DO NOTHING
       RETURNING id`,
      [clusterKey, title, rule.severity, [rule.conditionType], JSON.stringify({ signature: candidateSig })]
    );

    let clusterId: number;
    let openedNew: boolean;
    if (created.length > 0) {
      clusterId = created[0]!.id;
      openedNew = true;
    } else {
      const winner = await queryAll(
        `SELECT id FROM skynet.alert_clusters WHERE cluster_key = $1`,
        [clusterKey]
      );
      if (winner.length === 0) return null; // resolved between statements — bail to legacy delivery
      clusterId = winner[0]!.id;
      openedNew = false;
    }

    const memberInserted = await queryAll(
      `INSERT INTO skynet.alert_cluster_members
         (cluster_id, alert_id, node_id, node_name, rule_type, severity)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (alert_id) DO NOTHING
       RETURNING alert_id`,
      [clusterId, alertId, node.nodeId, node.nodeName, rule.conditionType, rule.severity]
    );
    if (memberInserted.length === 0) {
      // Alert was already a member elsewhere (redelivery) — never re-notify.
      openedNew = false;
    }
    if (openedNew) {
      await refreshClusterRanking(clusterId).catch(() => {});
    } else {
      // Lost the creation race — keep the winning cluster fresh.
      await query(
        `UPDATE skynet.alert_clusters SET last_alert_at = NOW() WHERE id = $1`,
        [clusterId]
      );
      await refreshClusterRanking(clusterId).catch(() => {});
    }
    return { clusterId, openedNew, title, memberCount: 1 };
  } catch (err) {
    if (isUndefinedTableError(err)) {
      warnMissingTablesOnce();
    } else {
      logger.error('[AlertClustering] assignment failed',
        err instanceof Error ? err : new Error(String(err)),
        { alertId });
    }
    return null;
  }
}

// ---------------------------------------------------------------------------
// API-facing queries
// ---------------------------------------------------------------------------

export async function listClusters(options: { status?: string; limit?: number } = {}): Promise<any[]> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const status = options.status;
  if (status && !['active', 'acknowledged', 'resolved'].includes(status)) {
    return [];
  }
  return queryAll(
    `SELECT c.id, c.cluster_key, c.title, c.status, c.severity, c.rule_types,
            c.started_at, c.last_alert_at, c.resolved_at, c.notified_at,
            c.confirmed_origin_node_id, c.feedback_outcome, c.feedback_by, c.feedback_at,
            COUNT(m.id) AS member_count
       FROM skynet.alert_clusters c
       LEFT JOIN skynet.alert_cluster_members m ON m.cluster_id = c.id
      WHERE ($1::text IS NULL OR c.status = $1)
      GROUP BY c.id
      ORDER BY c.last_alert_at DESC
      LIMIT $2`,
    [status ?? null, limit]
  );
}

export async function getCluster(clusterId: number): Promise<any | null> {
  const clusters = await queryAll(
    `SELECT id, cluster_key, title, status, severity, rule_types,
            started_at, last_alert_at, resolved_at, notified_at,
            confirmed_origin_node_id, feedback_outcome, feedback_by, feedback_at, metadata
       FROM skynet.alert_clusters
      WHERE id = $1`,
    [clusterId]
  );
  if (clusters.length === 0) return null;
  const members = await queryAll(
    `SELECT m.id, m.alert_id, m.node_id, m.node_name, m.rule_type, m.severity,
            m.origin_score, m.origin_reasons, m.added_at,
            a.title AS alert_title, a.status AS alert_status, a.triggered_at
       FROM skynet.alert_cluster_members m
       LEFT JOIN skynet.alerts a ON a.id = m.alert_id
      WHERE m.cluster_id = $1
      ORDER BY m.origin_score DESC NULLS LAST, m.added_at ASC`,
    [clusterId]
  );
  return { ...clusters[0], members };
}

/**
 * Record operator feedback for a cluster: which node was the real origin and
 * whether the grouping was useful at all. This is the learning signal for
 * future probable-origin rankings. Returns the updated cluster, or null when
 * the cluster does not exist.
 */
export async function recordClusterFeedback(
  clusterId: number,
  input: { originNodeId: string | null; outcome: ClusterFeedbackOutcome; by: string }
): Promise<any | null> {
  const updated = await queryAll(
    `UPDATE skynet.alert_clusters
        SET confirmed_origin_node_id = $2,
            feedback_outcome = $3,
            feedback_by = $4,
            feedback_at = NOW()
      WHERE id = $1
      RETURNING id`,
    [clusterId, input.originNodeId, input.outcome, input.by]
  );
  if (updated.length === 0) return null;
  return getCluster(clusterId);
}

/**
 * Resolve active clusters whose member alerts have all resolved. Called at
 * the end of each engine run; best-effort (missing tables are ignored).
 */
export async function sweepResolvedClusters(): Promise<number> {
  try {
    const res = await query(
      `UPDATE skynet.alert_clusters c
          SET status = 'resolved', resolved_at = NOW()
        WHERE c.status = 'active'
          AND NOT EXISTS (
            SELECT 1
              FROM skynet.alert_cluster_members m
              JOIN skynet.alerts a ON a.id = m.alert_id
             WHERE m.cluster_id = c.id
               AND a.status = 'active'
          )
        RETURNING id`
    );
    return res?.rows?.length ?? 0;
  } catch (err) {
    if (isUndefinedTableError(err)) {
      warnMissingTablesOnce();
    } else {
      logger.error('[AlertClustering] resolved-cluster sweep failed',
        err instanceof Error ? err : new Error(String(err)));
    }
    return 0;
  }
}
