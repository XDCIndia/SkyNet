/**
 * XDC SkyNet — Canonical Alert Engine
 * Issue #498: Consolidate the parallel alert pipelines into one engine.
 * Supersedes:
 *   - lib/alert-trigger-engine.ts  (env-var thresholds, own pg.Pool) — deleted
 *   - services/alert-trigger.ts    (second trigger loop, broken schema) — deleted
 *   - lib/alerting.ts              (third delivery path, no importers) — deleted
 *
 * Design (Prometheus-style):
 *   1. Rules live in ONE place: skynet.alert_rules (thresholds per rule,
 *      editable via /api/v1/alerts/rules). When the table is empty the engine
 *      falls back to env-var defaults as BOOTSTRAP-ONLY rules so behavior is
 *      preserved until the seed migration lands.
 *   2. Evaluation computes a single fingerprint per (rule, condition, node) —
 *      fixing the #452 dedup-key bug — and inserts into skynet.alerts exactly
 *      once per firing (dedup on active alert + per-rule cooldown).
 *   3. Delivery is a separate stage: WS broadcast + lib/alert-delivery
 *      (Telegram/webhook). No delivery logic inside the evaluator.
 *   4. Silences + inhibition (#496, lib/alert-silences) are enforced before
 *      any insert or notification; on-call channels (#497) are served by
 *      lib/alert-escalation.ts sweeping the alerts this engine inserts.
 *   5. Hysteresis + flap detection (#668): rules may set a separate
 *      restore_threshold_value (a firing alert only resolves once the value
 *      crosses it) and min_breach_minutes (a breach must hold this long
 *      before firing). Per-fingerprint state in skynet.alert_condition_states
 *      tracks pending/firing/ok transitions; too many transitions inside the
 *      flap window suppresses the alert until the condition is stable.
 *   6. Composite Boolean monitors (#640): rules with condition_type
 *      'composite' evaluate an AND/OR/NOT expression tree
 *      (alert_rules.expression, JSONB) over the sample-based leaf conditions.
 *      group_by aggregates breaching nodes into one alert per group;
 *      for_duration_minutes extends the #668 minimum time-in-state.
 *   7. Autonomous investigation (#746): every newly-fired alert is handed to
 *      lib/alert-investigator.ts, which gathers evidence and stores a
 *      root-cause report in skynet.alert_investigations (migration 172).
 *   8. Alert clustering (#749): before channel delivery each firing alert is
 *      assigned to a grouped incident (lib/alert-clustering.ts, migration
 *      173). Only a NEWLY opened grouped incident sends a notification;
 *      alerts joining an existing cluster stay visible (WS broadcast +
 *      alerts UI) but their channel fan-out is suppressed. When the
 *      clustering tables are missing the engine falls back to per-alert
 *      delivery.
 *   9. On-chain response actions (#707): every firing alert is also handed
 *      to lib/relayer-workflows.ts, which executes each matching enabled
 *      relayer workflow (dry-run eth_call simulation by default; live mode
 *      dispatches to an HMAC-signed relayer service). Fire-and-forget —
 *      response actions never delay or break alerting.
 *  10. Consensus-event rules (#1140, #1162, #1169): penalty_applied,
 *      round_timeout_rate, quorum_margin, gap_block_streak, chain_tip_stale,
 *      missed_seal_rate, missed_seal_streak. Evaluated by lib/consensus-alert-
 *      inputs.ts under the measured/unmeasured contract (an unmeasured input
 *      fires nothing and resolves nothing). They need RPC calls, so the 60 s
 *      engine loop skips them; the default-OFF ConsensusAlerts job
 *      (JOB_CONSENSUS_ALERTS_ENABLED) runs them through runAlertEngine
 *      ({ onlyConsensus: true }). Resolution sends a resolved notice.
 *  11. clock_skew (#1149): median of the heartbeat clock_offset_ms over the
 *      rule window; needs >= 3 samples, so a node reporting nothing never fires.
 *  12. fireOneShotAlert (#1158 fork countdown, #1159 watchlist): deduped
 *      one-shot events through the same delivery path.
 */

import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { broadcastAlert } from './websocket';
import { deliverAlert } from './alert-delivery';
import { notifyResolvedAlerts } from './alert-resolution-notify';
import { findMatchingActiveSilence, isInhibitedByNodeDown } from './alert-silences';
import { tryAutoInvestigateAlert } from './alert-investigator';
import { assignAlertToCluster, sweepResolvedClusters } from './alert-clustering';
import { handleAlertFired, tickRunbooks } from '@/services/runbook-engine';
import { tryTriggerRelayerWorkflows } from './relayer-workflows';
import { recordAlertFired, recordAlertEngineRun } from './metrics';
import { reportJobRun } from './job-monitor';
import {
  DEFAULT_CHAIN_TIP_STALE_SECONDS,
  defaultConsensusInputs,
  evaluateConsensusRule,
  holdsInDeadBand,
  isConsensusAlertType,
  type ConsensusEvaluation,
} from './consensus-alert-inputs';
import {
  CompositeExpression,
  computeGroupKeys,
  describeCompositeExpression,
  expressionRequiresMetrics,
} from './alert-expressions';
import { latestSamplesWithNodes, syncStalledNodes, divergentBlockHashes, clockOffsetMedians } from '@/lib/db/queries/node-metrics-internal';
import { evaluateClockSkew, MIN_CLOCK_SKEW_SAMPLES } from './clock-skew';

// ─────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────

export type AlertConditionType =
  | 'node_offline'
  | 'sync_stall'
  | 'sync_behind'
  | 'peer_count'
  | 'disk_usage'
  | 'cpu_usage'
  | 'memory_usage'
  | 'block_divergence'
  | 'reorg_depth'
  | 'stall_risk'
  | 'contract_event'
  | 'bridge_invariant'
  | 'privileged_op'
  | 'reward_shortfall'
  | 'slashing_risk'
  | 'multisig_stale_tx'
  | 'signer_inactive'
  | 'treasury_config_drift'
  | 'treasury_outflow'
  | 'exchange_reserve'
  | 'whale_flow'
  | 'dormancy_wake'
  | 'composite'
  // #1140 / #1162 / #1169 — consensus-event rules (see lib/consensus-alert-inputs.ts)
  | 'penalty_applied'
  | 'round_timeout_rate'
  | 'quorum_margin'
  | 'gap_block_streak'
  | 'chain_tip_stale'
  | 'missed_seal_rate'
  | 'missed_seal_streak'
  // #1149 — median node clock offset above threshold (lib/clock-skew.ts)
  | 'clock_skew'
  // #1150 — node client N releases behind the latest stored release (lib/client-releases.ts)
  | 'client_outdated'
  // One-shot event alerts (no alert_rules row): #1158 fork countdown, #1159 watchlist
  | 'upgrade_countdown'
  | 'watchlist_event';

export type AlertSeverity = 'critical' | 'warning' | 'info';

export interface AlertRule {
  id: string;
  name: string;
  nodeId: string | null;
  conditionType: AlertConditionType;
  thresholdValue: number;
  durationMinutes: number;
  severity: AlertSeverity;
  cooldownMinutes: number;
  /**
   * #668 hysteresis: once firing, the alert only resolves when the value
   * crosses this separate restore threshold. NULL = same as thresholdValue
   * (no dead band).
   */
  restoreThresholdValue: number | null;
  /**
   * #668 minimum time-in-state: a fresh breach must hold continuously for
   * this many minutes before the alert may fire. 0 = fire immediately.
   */
  minBreachMinutes: number;
  /**
   * #640 composite rules: boolean AND/OR/NOT tree over sample-based leaf
   * conditions. NULL unless conditionType is 'composite'.
   */
  expression: CompositeExpression | null;
  /**
   * #640 per-tag multi-alerts: when non-empty, breaching nodes are grouped
   * by these attributes ('tag', 'role', 'location_country', 'network',
   * 'client_type') and the rule fires one alert per group once at least
   * thresholdValue nodes in the group breach. Empty = per-node alerts.
   */
  groupBy: string[];
  /**
   * #640 minimum breach duration for composite rules. The engine uses
   * max(minBreachMinutes, forDurationMinutes) as the minimum time-in-state.
   */
  forDurationMinutes: number;
}

/** Latest-metric sample for one node, plus fleet context. */
export interface MetricSample {
  nodeId: string;
  nodeName: string;
  blockHeight: number | null;
  peerCount: number | null;
  cpuPercent: number | null;
  memoryPercent: number | null;
  diskPercent: number | null;
  lastHeartbeat: Date | null;
  fleetMaxHeight: number | null;
}

export interface ConditionResult {
  triggered: boolean;
  message: string;
  value: number;
}

export interface EngineRunSummary {
  rulesEvaluated: number;
  totalNewAlerts: number;
  resolved: number;
  results: Array<{ rule: string; newAlerts: number; skipped: number; unmeasured?: string }>;
}

// ─────────────────────────────────────────────────────────────
// Pure evaluation helpers (unit-tested)
// ─────────────────────────────────────────────────────────────

/** Single dedup fingerprint per (rule, condition, node) firing — fixes #452. */
export function computeFingerprint(
  ruleId: string,
  conditionType: string,
  nodeKey: string
): string {
  return `${ruleId}:${conditionType}:${nodeKey}`;
}

/** Cooldown check: true when the rule fired within the cooldown window. */
export function isInCooldown(
  lastTriggeredAt: Date | string | null | undefined,
  cooldownMinutes: number,
  now: Date = new Date()
): boolean {
  if (!lastTriggeredAt) return false;
  const last = new Date(lastTriggeredAt).getTime();
  if (Number.isNaN(last)) return false;
  return now.getTime() - last < cooldownMinutes * 60_000;
}

/**
 * Evaluate a latest-metric condition for one node.
 * `sync_stall` and `block_divergence` are set-based and evaluated in SQL;
 * they are not handled here.
 */
export function evaluateCondition(
  conditionType: AlertConditionType,
  thresholdValue: number,
  sample: MetricSample,
  now: Date = new Date()
): ConditionResult {
  const none: ConditionResult = { triggered: false, message: '', value: 0 };

  switch (conditionType) {
    case 'node_offline': {
      const offlineMinutes = sample.lastHeartbeat
        ? (now.getTime() - new Date(sample.lastHeartbeat).getTime()) / 60_000
        : Infinity;
      return {
        triggered: offlineMinutes > thresholdValue,
        message: `No heartbeat received for ${Math.floor(offlineMinutes)}+ minutes (threshold: ${thresholdValue})`,
        value: offlineMinutes,
      };
    }

    case 'peer_count': {
      const peers = sample.peerCount ?? 0;
      return {
        triggered: peers < thresholdValue,
        message: `Peer count dropped to ${peers} (threshold: ${thresholdValue})`,
        value: peers,
      };
    }

    case 'disk_usage': {
      const disk = sample.diskPercent ?? 0;
      return {
        triggered: disk > thresholdValue,
        message: `Disk usage at ${disk.toFixed(1)}% (threshold: ${thresholdValue}%)`,
        value: disk,
      };
    }

    case 'cpu_usage': {
      const cpu = sample.cpuPercent ?? 0;
      return {
        triggered: cpu > thresholdValue,
        message: `CPU usage at ${cpu.toFixed(1)}% (threshold: ${thresholdValue}%)`,
        value: cpu,
      };
    }

    case 'memory_usage': {
      const mem = sample.memoryPercent ?? 0;
      return {
        triggered: mem > thresholdValue,
        message: `Memory usage at ${mem.toFixed(1)}% (threshold: ${thresholdValue}%)`,
        value: mem,
      };
    }

    case 'sync_behind': {
      if (sample.blockHeight == null || sample.fleetMaxHeight == null) return none;
      const behind = sample.fleetMaxHeight - sample.blockHeight;
      return {
        triggered: behind > thresholdValue,
        message: `Node is ${behind} blocks behind the fleet (threshold: ${thresholdValue})`,
        value: behind,
      };
    }

    default:
      return none;
  }
}

// ─────────────────────────────────────────────────────────────
// Issue #640: composite (Boolean) expressions — pure, unit-tested
// ─────────────────────────────────────────────────────────────

/**
 * Evaluate a composite expression tree against one node's latest sample.
 * Leaves delegate to evaluateCondition; AND requires every child, OR any
 * child, NOT inverts its child. The message lists the triggered branches;
 * the value is the maximum value among triggered branches (0 for a pure
 * NOT trigger).
 */
export function evaluateCompositeExpression(
  expr: CompositeExpression,
  sample: MetricSample,
  now: Date = new Date()
): ConditionResult {
  if ('op' in expr) {
    if (expr.op === 'not') {
      const inner = evaluateCompositeExpression(expr.condition, sample, now);
      return {
        triggered: !inner.triggered,
        message: inner.triggered
          ? ''
          : `NOT (${describeCompositeExpression(expr.condition)})`,
        value: 0,
      };
    }
    const results = expr.conditions.map(c => evaluateCompositeExpression(c, sample, now));
    const triggered = expr.op === 'and'
      ? results.every(r => r.triggered)
      : results.some(r => r.triggered);
    const active = results.filter(r => r.triggered && r.message);
    return {
      triggered,
      message: active.map(r => r.message).join(expr.op === 'and' ? ' AND ' : ' OR '),
      value: active.length > 0 ? Math.max(...active.map(r => r.value)) : 0,
    };
  }
  return evaluateCondition(expr.type, expr.threshold, sample, now);
}

// ─────────────────────────────────────────────────────────────
// Issue #668: hysteresis + flap detection (pure, unit-tested)
// ─────────────────────────────────────────────────────────────

/**
 * #668 hysteresis — true when the value has recovered past the RESTORE
 * threshold (the healthy side of the dead band). A firing alert whose value
 * sits between threshold_value and restore_threshold_value stays firing.
 * Only meaningful for sample-based conditions; anything else reports
 * recovered immediately (legacy behavior).
 */
export function evaluateRestore(
  conditionType: AlertConditionType,
  restoreThresholdValue: number,
  sample: MetricSample,
  now: Date = new Date()
): boolean {
  switch (conditionType) {
    case 'node_offline': {
      if (!sample.lastHeartbeat) return false; // no heartbeat = still offline
      const offlineMinutes =
        (now.getTime() - new Date(sample.lastHeartbeat).getTime()) / 60_000;
      return offlineMinutes <= restoreThresholdValue;
    }
    case 'peer_count':
      return (sample.peerCount ?? 0) >= restoreThresholdValue;
    case 'disk_usage':
      return (sample.diskPercent ?? 0) <= restoreThresholdValue;
    case 'cpu_usage':
      return (sample.cpuPercent ?? 0) <= restoreThresholdValue;
    case 'memory_usage':
      return (sample.memoryPercent ?? 0) <= restoreThresholdValue;
    case 'sync_behind': {
      // Missing data cannot prove the node is still behind — treat as recovered.
      if (sample.blockHeight == null || sample.fleetMaxHeight == null) return true;
      return sample.fleetMaxHeight - sample.blockHeight <= restoreThresholdValue;
    }
    default:
      return true;
  }
}

export interface FlapConfig {
  /** Sliding window in which firing<->ok transitions are counted. */
  windowMinutes: number;
  /** Transitions inside the window that trigger suppression. */
  maxTransitions: number;
  /** How long a flapping alert stays suppressed ("until stable"). */
  suppressMinutes: number;
}

export interface FlapState {
  flapCount: number;
  flapWindowStartedAt: Date | null;
}

export interface FlapTransitionResult extends FlapState {
  /** Set when this transition tripped the flap detector. */
  suppressedUntil: Date | null;
}

/**
 * #668 flap detection — record one firing<->ok state transition. When the
 * number of transitions inside the sliding window reaches maxTransitions the
 * condition is flapping: suppress it for suppressMinutes and restart the
 * counter so post-suppression flaps are measured fresh.
 */
export function recordFlapTransition(
  prev: FlapState,
  cfg: FlapConfig,
  now: Date = new Date()
): FlapTransitionResult {
  const started = prev.flapWindowStartedAt;
  const inWindow =
    started != null && now.getTime() - started.getTime() < cfg.windowMinutes * 60_000;
  const flapCount = inWindow ? prev.flapCount + 1 : 1;
  const flapWindowStartedAt = inWindow ? started : now;

  if (flapCount >= cfg.maxTransitions) {
    return {
      flapCount: 0,
      flapWindowStartedAt: null,
      suppressedUntil: new Date(now.getTime() + cfg.suppressMinutes * 60_000),
    };
  }
  return { flapCount, flapWindowStartedAt, suppressedUntil: null };
}

/** Flap detector tuning — deployment-wide env vars with sane defaults. */
export function getFlapConfig(): FlapConfig {
  return {
    windowMinutes: envInt('ALERT_FLAP_WINDOW_MINUTES', 30),
    maxTransitions: Math.max(2, envInt('ALERT_FLAP_MAX_TRANSITIONS', 4)),
    suppressMinutes: envInt('ALERT_FLAP_SUPPRESS_MINUTES', 60),
  };
}

// ─────────────────────────────────────────────────────────────
// Bootstrap-only default rules (env vars). Used ONLY when
// skynet.alert_rules is empty — once rules exist in the DB they
// are the single source of truth.
// ─────────────────────────────────────────────────────────────

function envInt(name: string, fallback: number): number {
  const v = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
}

export function buildBootstrapRules(): AlertRule[] {
  const cooldown = envInt('ALERT_COOLDOWN_MINUTES', 30);
  const rules: AlertRule[] = [
    {
      id: 'bootstrap:node_offline',
      name: 'Node offline (env bootstrap)',
      nodeId: null,
      conditionType: 'node_offline',
      thresholdValue: envInt('ALERT_OFFLINE_MINUTES', 5),
      durationMinutes: 5,
      severity: 'critical',
      cooldownMinutes: cooldown,
      restoreThresholdValue: null,
      minBreachMinutes: 0,
      expression: null,
      groupBy: [],
      forDurationMinutes: 0,
    },
    {
      id: 'bootstrap:sync_stall',
      name: 'Sync stall (env bootstrap)',
      nodeId: null,
      conditionType: 'sync_stall',
      thresholdValue: envInt('ALERT_SYNC_STALL_MINUTES', 10),
      durationMinutes: 5,
      severity: 'warning',
      cooldownMinutes: cooldown,
      restoreThresholdValue: null,
      minBreachMinutes: 0,
      expression: null,
      groupBy: [],
      forDurationMinutes: 0,
    },
    {
      id: 'bootstrap:peer_count',
      name: 'Peer drop (env bootstrap)',
      nodeId: null,
      conditionType: 'peer_count',
      thresholdValue: envInt('ALERT_PEER_DROP_THRESHOLD', 2),
      durationMinutes: 5,
      severity: 'warning',
      cooldownMinutes: cooldown,
      restoreThresholdValue: null,
      minBreachMinutes: 0,
      expression: null,
      groupBy: [],
      forDurationMinutes: 0,
    },
    {
      id: 'bootstrap:block_divergence',
      name: 'Block divergence (env bootstrap)',
      nodeId: null,
      conditionType: 'block_divergence',
      thresholdValue: 1,
      durationMinutes: 5,
      severity: 'critical',
      cooldownMinutes: cooldown,
      restoreThresholdValue: null,
      minBreachMinutes: 0,
      expression: null,
      groupBy: [],
      forDurationMinutes: 0,
    },
  ];
  return [...rules, ...buildConsensusBootstrapRules(cooldown)];
}

/**
 * #1162 — bootstrap chain-halt rule. Disabled unless
 * ALERT_CHAIN_TIP_STALE_ENABLED=true (it needs a reachable reference RPC).
 */
function buildConsensusBootstrapRules(cooldown: number): AlertRule[] {
  if (process.env.ALERT_CHAIN_TIP_STALE_ENABLED !== 'true') return [];
  return [
    {
      id: 'bootstrap:chain_tip_stale',
      name: 'Chain halt (env bootstrap)',
      nodeId: null,
      conditionType: 'chain_tip_stale',
      thresholdValue: envInt('ALERT_CHAIN_TIP_STALE_SECONDS', DEFAULT_CHAIN_TIP_STALE_SECONDS),
      durationMinutes: 5,
      severity: 'critical',
      cooldownMinutes: cooldown,
      restoreThresholdValue: null,
      minBreachMinutes: 0,
      expression: null,
      groupBy: [],
      forDurationMinutes: 0,
    },
  ];
}

// ─────────────────────────────────────────────────────────────
// Rule loading
// ─────────────────────────────────────────────────────────────

async function loadRules(): Promise<AlertRule[]> {
  const result = await query(`
    SELECT id, name, node_id, condition_type, threshold_value,
           duration_minutes, severity, cooldown_minutes,
           restore_threshold_value, min_breach_minutes,
           expression, group_by, for_duration_minutes
    FROM skynet.alert_rules
    WHERE is_active = true
  `).catch((err: any) => {
    // cooldown_minutes predates migration 038; restore_threshold_value /
    // min_breach_minutes predate migration 149; expression / group_by /
    // for_duration_minutes predate migration 159 — retry without them
    if (err?.message?.includes('cooldown_minutes') ||
        err?.message?.includes('restore_threshold_value') ||
        err?.message?.includes('min_breach_minutes') ||
        err?.message?.includes('expression') ||
        err?.message?.includes('group_by') ||
        err?.message?.includes('for_duration_minutes')) {
      return query(`
        SELECT id, name, node_id, condition_type, threshold_value,
               duration_minutes, severity, 30 AS cooldown_minutes
        FROM skynet.alert_rules
        WHERE is_active = true
      `);
    }
    throw err;
  });

  return result.rows.map((r: any) => ({
    id: String(r.id),
    name: r.name || r.condition_type,
    nodeId: r.node_id ? String(r.node_id) : null,
    conditionType: r.condition_type as AlertConditionType,
    thresholdValue: Number(r.threshold_value),
    durationMinutes: Number(r.duration_minutes ?? 5),
    severity: (r.severity || 'warning') as AlertSeverity,
    cooldownMinutes: Number(r.cooldown_minutes ?? 30),
    restoreThresholdValue:
      r.restore_threshold_value != null ? Number(r.restore_threshold_value) : null,
    minBreachMinutes: Number(r.min_breach_minutes ?? 0),
    expression: (r.expression ?? null) as CompositeExpression | null,
    groupBy: Array.isArray(r.group_by) ? r.group_by.map(String) : [],
    forDurationMinutes: Number(r.for_duration_minutes ?? 0),
  }));
}

// ─────────────────────────────────────────────────────────────
// Candidate queries — set-based breaching-node detection.
// All thresholds are coerced to safe integers (#226 pattern).
// ─────────────────────────────────────────────────────────────

interface BreachingNode {
  /** NULL for non-node alerts (contract_event) — alerts.node_id is nullable. */
  nodeId: string | null;
  nodeName: string;
  /** Stable dedup key — usually nodeId, a group key for fleet-wide rules. */
  fingerprintKey: string;
  message: string;
  value: number;
}

function safeInt(v: unknown, fallback: number): number {
  const n = Number.parseInt(String(v ?? ''), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * alerts.rule_id is a uuid FK to alert_rules. Synthetic rules (env bootstrap,
 * contract watches) carry non-uuid ids — those map to NULL instead of
 * failing the insert with an invalid-uuid error.
 */
function asDbRuleId(ruleId: string): string | null {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(ruleId)
    ? ruleId
    : null;
}

/** How fresh a node's latest metric must be for metric-based conditions. */
const METRIC_FRESHNESS_MS = 5 * 60_000;

interface NodeSample extends MetricSample {
  lastMetricAt: Date | null;
  // #640 group_by attributes (composite rules)
  tags: string[];
  role: string | null;
  locationCountry: string | null;
  network: string | null;
  clientType: string | null;
}

/**
 * Latest metrics for every active node (or one node), plus fleet max height.
 * One query per engine run; rule conditions are then evaluated in JS by the
 * pure, unit-tested evaluateCondition().
 *
 * #353: some baselined/bootstrap databases lack `skynet.nodes.last_heartbeat`
 * (migration 125 adds it). When the column is missing we fall back to
 * `last_seen`, which every heartbeat writer updates in tandem.
 */
async function getLatestSamples(nodeId?: string | null): Promise<NodeSample[]> {
  const res = await latestSamplesWithNodes(query, 'n.last_heartbeat', nodeId).catch((err: any) => {
    if (err?.message?.includes('last_heartbeat')) {
      logger.warn('[AlertEngine] n.last_heartbeat missing — falling back to n.last_seen (#353)');
      return latestSamplesWithNodes(query, 'n.last_seen', nodeId);
    }
    throw err;
  });

  return res.rows.map((r: any) => ({
    nodeId: r.node_id,
    nodeName: r.node_name || r.node_id,
    blockHeight: r.block_height != null ? Number(r.block_height) : null,
    peerCount: r.peer_count != null ? Number(r.peer_count) : null,
    cpuPercent: r.cpu_percent != null ? Number(r.cpu_percent) : null,
    memoryPercent: r.memory_percent != null ? Number(r.memory_percent) : null,
    diskPercent: r.disk_percent != null ? Number(r.disk_percent) : null,
    lastHeartbeat: r.last_heartbeat ? new Date(r.last_heartbeat) : null,
    lastMetricAt: r.last_metric_at ? new Date(r.last_metric_at) : null,
    fleetMaxHeight: r.fleet_max_height != null ? Number(r.fleet_max_height) : null,
    tags: Array.isArray(r.tags) ? r.tags.map(String) : [],
    role: r.role ?? null,
    locationCountry: r.location_country ?? null,
    network: r.network ?? null,
    clientType: r.client_type ?? null,
  }));
}

// Condition types evaluated in JS against the latest metric sample.
const SAMPLE_BASED_CONDITIONS: AlertConditionType[] = [
  'node_offline', 'peer_count', 'disk_usage', 'cpu_usage', 'memory_usage', 'sync_behind',
];

async function findBreachingNodes(
  rule: AlertRule,
  samples?: NodeSample[]
): Promise<BreachingNode[]> {
  const threshold = safeInt(rule.thresholdValue, 0);
  const nodeFilter = rule.nodeId ? 'AND n.id = $2' : '';
  const params: unknown[] = rule.nodeId ? [threshold, rule.nodeId] : [threshold];

  // JS-evaluated conditions: pure evaluateCondition over the latest samples
  if (SAMPLE_BASED_CONDITIONS.includes(rule.conditionType)) {
    const now = new Date();
    const list = samples ?? (await getLatestSamples(rule.nodeId));
    const breaching: BreachingNode[] = [];

    for (const sample of list) {
      // Metric-based conditions require a fresh metric row; node_offline
      // reasons about last_heartbeat instead.
      if (rule.conditionType !== 'node_offline') {
        if (!sample.lastMetricAt ||
            now.getTime() - sample.lastMetricAt.getTime() > METRIC_FRESHNESS_MS) {
          continue;
        }
      }

      const result = evaluateCondition(rule.conditionType, threshold, sample, now);
      if (result.triggered) {
        breaching.push({
          nodeId: sample.nodeId,
          nodeName: sample.nodeName,
          fingerprintKey: sample.nodeId,
          message: result.message,
          value: result.value,
        });
      }
    }
    return breaching;
  }

  // #640 — composite rules: boolean expression over the latest samples,
  // optionally aggregated into one alert per group_by group.
  if (rule.conditionType === 'composite') {
    return findCompositeBreaches(rule, samples);
  }

  switch (rule.conditionType) {
    case 'sync_stall': {
      // Block height unchanged across the threshold window, node still online
      const res = await syncStalledNodes(query, nodeFilter, params);
      return res.rows.map((r: any) => ({
        nodeId: r.node_id,
        nodeName: r.node_name || r.node_id,
        fingerprintKey: r.node_id,
        message: `Block height stuck at ${r.block_height} for ${threshold}+ minutes`,
        value: Number(r.block_height) || 0,
      }));
    }

    case 'block_divergence': {
      try {
        const res = await divergentBlockHashes(query);
        return res.rows.map((r: any) => ({
          nodeId: r.node_ids[0], // attribute to first disagreeing node (FK-safe)
          nodeName: `Fleet (height ${r.block_height})`,
          fingerprintKey: `divergence:${r.block_height}`,
          message: `Nodes disagree at height ${r.block_height}: ${r.hashes.join(' vs ')}`,
          value: Number(r.block_height) || 0,
        }));
      } catch (err: any) {
        // block_hash column may not exist yet — log but don't crash
        if (!err?.message?.includes('block_hash')) {
          logger.error('[AlertEngine] block divergence check error',
            err instanceof Error ? err : new Error(String(err)));
        }
        return [];
      }
    }

    case 'reorg_depth': {
      // #1144 — fire on reorgs deeper than threshold_value (default 3) seen
      // in the last hour (skynet.chain_reorg_events, migration 256). Fleet-
      // scoped; fingerprinted per event id so each reorg alerts once.
      const minDepth = threshold > 0 ? threshold : 3;
      try {
        const res = await query(
          `SELECT id, chain_id, depth, fork_block
             FROM skynet.chain_reorg_events
            WHERE detected_at > NOW() - INTERVAL '1 hour' AND depth > $1
            ORDER BY detected_at DESC LIMIT 50`,
          [minDepth]
        );
        return res.rows.map((r: any) => ({
          nodeId: null,
          nodeName: `Chain ${r.chain_id}`,
          fingerprintKey: `reorg:${r.id}`,
          message: `Chain ${r.chain_id} reorg of depth ${r.depth} at block ${r.fork_block} (threshold: ${minDepth})`,
          value: Number(r.depth) || 0,
        }));
      } catch (err: any) {
        if (!err?.message?.includes('does not exist')) {
          logger.error('[AlertEngine] reorg depth check error',
            err instanceof Error ? err : new Error(String(err)));
        }
        return [];
      }
    }

    case 'clock_skew': {
      // #1149 — median heartbeat clock offset over the window (>= 3 samples,
      // NULL offsets ignored) vs threshold_value ms. A node that reports no
      // offset has no samples and is never flagged.
      const rows = await clockOffsetMedians(query, Math.max(5, safeInt(rule.durationMinutes, 5)), rule.nodeId);
      return evaluateClockSkew(
        rows.rows.map((r: any) => ({
          nodeId: String(r.node_id),
          nodeName: r.node_name || String(r.node_id),
          medianMs: Number(r.median_ms),
          samples: Number(r.samples),
        })),
        threshold
      ).map((b) => ({
        nodeId: b.nodeId,
        nodeName: b.nodeName,
        fingerprintKey: b.nodeId,
        message: b.message,
        value: b.value,
      }));
    }

    case 'client_outdated': {
      // #1150 — threshold_value = releases behind (default 1). Node or release
      // unmeasured => never fires. Fingerprint is per node (existing dedupe).
      const { getFleetClientVersions } = await import('./client-cve-monitor');
      const { getLatestReleaseTags, evaluateClientOutdated } = await import('./client-releases');
      const tags = await getLatestReleaseTags();
      if (tags.size === 0) return [];
      const nodes = (await getFleetClientVersions()).filter((n) => !rule.nodeId || n.node_id === rule.nodeId);
      return evaluateClientOutdated(nodes, tags, threshold).map((h) => ({
        nodeId: h.node.node_id,
        nodeName: h.node.node_name || h.node.node_id,
        fingerprintKey: h.node.node_id,
        message: `Client ${h.node.client_version ?? ''} is ${h.behind} release(s) behind ${h.tag} (threshold: ${Math.max(1, threshold || 1)})`,
        value: h.behind,
      }));
    }

    case 'stall_risk': {
      // #478 — predictive stall detection. Matches nodes with an open
      // stall prediction whose ETA is within threshold_value minutes
      // (written by the StallPredictor background job; migration 104).
      try {
        const res = await query(`
          SELECT DISTINCT n.id AS node_id, n.name AS node_name,
                 sp.eta_minutes
          FROM skynet.nodes n
          JOIN skynet.stall_predictions sp ON sp.node_id = n.id
          WHERE n.is_active = true
            AND sp.outcome_recorded_at IS NULL
            AND sp.eta_minutes IS NOT NULL
            AND sp.eta_minutes <= $1
            ${nodeFilter}
        `, params);
        return res.rows.map((r: any) => ({
          nodeId: r.node_id,
          nodeName: r.node_name || r.node_id,
          fingerprintKey: r.node_id,
          message: `Stall predicted within ${r.eta_minutes} minutes (threshold: ${threshold})`,
          value: Number(r.eta_minutes) || 0,
        }));
      } catch (err: any) {
        // stall_predictions table may not exist yet — rule matches nothing
        if (!err?.message?.includes('does not exist')) {
          logger.error('[AlertEngine] stall risk check error',
            err instanceof Error ? err : new Error(String(err)));
        }
        return [];
      }
    }

    default:
      return [];
  }
}

// ─────────────────────────────────────────────────────────────
// Issue #640: composite rule evaluation (per-node + group_by)
// ─────────────────────────────────────────────────────────────

/**
 * Evaluate a composite rule against the latest samples.
 *
 * Without group_by the rule behaves like a sample-based rule: one candidate
 * per breaching node. With group_by, breaching nodes are bucketed by the
 * configured attributes and the rule yields ONE candidate per group once at
 * least threshold_value nodes in that group breach — group candidates are
 * fleet-scoped (node_id NULL), fingerprinted by their group key.
 */
async function findCompositeBreaches(
  rule: AlertRule,
  samples?: NodeSample[]
): Promise<BreachingNode[]> {
  const expr = rule.expression;
  if (!expr) {
    logger.warn(`[AlertEngine] composite rule "${rule.name}" has no expression — skipping`);
    return [];
  }

  const now = new Date();
  const list = samples ?? (await getLatestSamples(rule.nodeId));
  const needsMetrics = expressionRequiresMetrics(expr);
  const hits: Array<{ sample: NodeSample; result: ConditionResult }> = [];

  for (const sample of list) {
    // Same freshness rule as sample-based conditions, unless every leaf
    // reasons about last_heartbeat (node_offline only).
    if (needsMetrics &&
        (!sample.lastMetricAt ||
         now.getTime() - sample.lastMetricAt.getTime() > METRIC_FRESHNESS_MS)) {
      continue;
    }
    const result = evaluateCompositeExpression(expr, sample, now);
    if (result.triggered) hits.push({ sample, result });
  }

  if (rule.groupBy.length === 0) {
    return hits.map(({ sample, result }) => ({
      nodeId: sample.nodeId,
      nodeName: sample.nodeName,
      fingerprintKey: sample.nodeId,
      message: result.message,
      value: result.value,
    }));
  }

  // group_by: one candidate per group with >= threshold_value breaching nodes
  const minCount = Math.max(1, safeInt(rule.thresholdValue, 1));
  const groups = new Map<string, Array<{ sample: NodeSample; result: ConditionResult }>>();
  for (const hit of hits) {
    for (const key of computeGroupKeys(hit.sample, rule.groupBy)) {
      const members = groups.get(key) ?? [];
      members.push(hit);
      groups.set(key, members);
    }
  }

  const breaching: BreachingNode[] = [];
  for (const [key, members] of groups) {
    if (members.length < minCount) continue;
    const names = members.slice(0, 5).map(m => m.sample.nodeName).join(', ');
    const suffix = members.length > 5 ? `, +${members.length - 5} more` : '';
    breaching.push({
      nodeId: null, // fleet-scoped: no single node owns a group alert
      nodeName: key,
      fingerprintKey: `group:${key}`,
      message:
        `${members.length} node(s) in ${key} breaching (${names}${suffix}): ` +
        members[0]!.result.message,
      value: members.length,
    });
  }
  return breaching;
}

// ─────────────────────────────────────────────────────────────
// Silence + inhibition (Issue #496, ported from the deleted
// lib/alert-trigger-engine.ts) — enforced BEFORE any alert row
// is inserted or notification is sent. Both checks fail open when
// their tables are absent (migration not applied yet): alerting
// must fail loud, not silent.
// ─────────────────────────────────────────────────────────────

/** lib/db `query` matches the { query } client shape alert-silences expects. */
const silenceClient = { query };

/**
 * #496 — an active silence whose matchers cover this alert's labels drops
 * the candidate entirely (no row, no broadcast).
 */
async function isSilenced(
  rule: AlertRule,
  node: BreachingNode,
  fingerprint: string
): Promise<boolean> {
  try {
    const silence = await findMatchingActiveSilence(silenceClient, {
      node_id: node.nodeId ?? undefined,
      type: rule.conditionType,
      severity: rule.severity,
      fingerprint,
    });
    if (silence) {
      logger.info(
        `[AlertEngine] suppressed ${rule.conditionType} on ${node.nodeName} by silence #${silence.id}`,
        { reason: silence.reason || 'no reason given' }
      );
      return true;
    }
  } catch (err: any) {
    if (!err?.message?.includes('alert_silences')) {
      logger.error('[AlertEngine] silence check error',
        err instanceof Error ? err : new Error(String(err)));
    }
  }
  return false;
}

/**
 * #496 — inhibition: a firing node_down / node_offline alert for a node
 * suppresses its downstream peer-drop / sync-stall alerts. The canonical
 * condition type for the legacy `peer_drop` rule is `peer_count`.
 */
async function isInhibited(rule: AlertRule, node: BreachingNode): Promise<boolean> {
  // Non-node alerts (contract_event) have no node_down alert to be inhibited by.
  if (node.nodeId == null) return false;
  const ruleType = rule.conditionType === 'peer_count' ? 'peer_drop' : rule.conditionType;
  try {
    if (await isInhibitedByNodeDown(silenceClient, ruleType, node.nodeId)) {
      logger.info(
        `[AlertEngine] inhibited ${rule.conditionType} on ${node.nodeName}: node_down active for this node`
      );
      return true;
    }
  } catch (err: any) {
    if (!err?.message?.includes('column')) {
      logger.error('[AlertEngine] inhibition check error',
        err instanceof Error ? err : new Error(String(err)));
    }
  }
  return false;
}

// ─────────────────────────────────────────────────────────────
// Dedup + cooldown + insert (one alert row per firing)
// ─────────────────────────────────────────────────────────────

async function fireAlert(
  rule: AlertRule,
  node: BreachingNode,
  fingerprint: string
): Promise<number | null> {
  const cooldown = safeInt(rule.cooldownMinutes, 30);

  // Dedup: skip when an active alert exists for this fingerprint, or one
  // fired within the cooldown window (#452 — one alert per firing).
  const existing = await query(`
    SELECT id FROM skynet.alerts
    WHERE fingerprint = $1
      AND (status = 'active'
           OR triggered_at > NOW() - ($2 || ' minutes')::interval)
    LIMIT 1
  `, [fingerprint, cooldown]);

  if (existing.rows.length > 0) return null; // suppressed

  const title = `${rule.name}: ${node.nodeName}`;
  const dbRuleId = asDbRuleId(rule.id);
  const ins = await query(`
    INSERT INTO skynet.alerts
      (rule_id, node_id, node_name, rule_type, severity, title, message, status, fingerprint, triggered_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8, NOW())
    ON CONFLICT DO NOTHING
    RETURNING id
  `, [
    dbRuleId,
    node.nodeId,
    node.nodeName,
    rule.conditionType,
    rule.severity,
    title,
    node.message,
    fingerprint,
  ]);

  if (ins.rows.length === 0) return null; // lost an insert race — another worker fired it

  const alertId = Number(ins.rows[0].id);

  // Track per-rule trigger time (best-effort; column added by migration 038)
  if (dbRuleId) {
    await query(
      `UPDATE skynet.alert_rules SET last_triggered_at = NOW() WHERE id = $1`,
      [dbRuleId]
    ).catch(() => {});
  }

  return alertId;
}

/**
 * Resolve active alerts for this rule whose condition no longer holds.
 * Only touches fingerprints owned by this rule — legacy rows are untouched.
 */
async function resolveRecovered(
  rule: AlertRule,
  stillBreaching: Set<string>
): Promise<number> {
  const res = await query(`
    UPDATE skynet.alerts
    SET status = 'resolved', resolved_at = NOW()
    WHERE status = 'active'
      AND fingerprint LIKE $1
      AND NOT (fingerprint = ANY($2))
    RETURNING id, node_id, title, severity, message, triggered_at
  `, [`${rule.id}:${rule.conditionType}:%`, Array.from(stillBreaching)]).catch(() => ({ rows: [] as any[] }));
  // #1160/#1162: every resolved alert (consensus types included) gets one
  // resolved notice via the generic hook — a single owner, no double notice.
  void notifyResolvedAlerts(res.rows.map((r: any) => Number(r.id))); // #1160 one-line hook
  return res.rows.length;
}

// ─────────────────────────────────────────────────────────────
// Delivery stage — the ONLY place notifications leave the engine
// ─────────────────────────────────────────────────────────────

async function deliverFiring(
  alertId: number,
  rule: AlertRule,
  node: BreachingNode
): Promise<void> {
  const title = `${rule.name}: ${node.nodeName}`;

  // WebSocket broadcast (fire-and-forget; WS server may not be running)
  try {
    broadcastAlert({
      alertId,
      nodeId: node.nodeId ?? '',
      nodeName: node.nodeName,
      severity: rule.severity,
      title,
      message: node.message,
    });
  } catch {
    // WS not running — that's OK
  }

  // #749 — alert clustering (AIOps noise reduction): assign the alert to a
  // grouped incident BEFORE channel delivery. The alert always stays
  // individually visible (WS broadcast above + alerts UI); only the channel
  // fan-out is affected: a newly OPENED grouped incident sends one
  // notification, while an alert joining an existing cluster sends none.
  // null assignment (disabled, or migration 173 not applied) falls back to
  // the legacy per-alert delivery below.
  let notifyTitle = title;
  let notifyDescription = node.message;
  let openedClusterId: number | null = null;
  let suppressChannelDelivery = false;

  const assignment = await assignAlertToCluster(
    alertId,
    { name: rule.name, conditionType: rule.conditionType, severity: rule.severity },
    { nodeId: node.nodeId, nodeName: node.nodeName }
  );
  if (assignment) {
    if (assignment.openedNew) {
      openedClusterId = assignment.clusterId;
      notifyTitle = assignment.title;
      notifyDescription = `${node.message} — further related alerts are grouped into this incident (see /alerts/clusters).`;
    } else {
      suppressChannelDelivery = true;
    }
  }

  // Channel delivery (Telegram / webhook via alert_channels or env fallback)
  if (!suppressChannelDelivery) {
    try {
      await deliverAlert({
        id: alertId,
        node_id: node.nodeId ?? '',
        type: rule.conditionType,
        severity: rule.severity,
        title: notifyTitle,
        description: notifyDescription,
        detected_at: new Date().toISOString(),
        status: 'active',
      });
      if (openedClusterId != null) {
        await query(
          `UPDATE skynet.alert_clusters SET notified_at = NOW() WHERE id = $1 AND notified_at IS NULL`,
          [openedClusterId]
        ).catch(() => {});
      }
    } catch (err: any) {
      logger.error('[AlertEngine] delivery failed',
        err instanceof Error ? err : new Error(String(err)),
        { alertId });
    }
  }

  // #746: autonomously investigate the firing and store an evidence report.
  // Fire-and-forget: tryAutoInvestigateAlert never rejects, and the report
  // must not delay or break delivery.
  void tryAutoInvestigateAlert(alertId);

  // #751: hand the firing to the runbook engine — a matching active
  // runbook starts a run (dry-run simulates; live gates destructive steps
  // on operator approval). Fire-and-forget: handleAlertFired catches its
  // own errors and must never delay or break alerting.
  void handleAlertFired({
    alertId,
    // The canonical condition type for the legacy `peer_drop` runbook
    // trigger is `peer_count` (same mapping as inhibition above).
    ruleType: rule.conditionType === 'peer_count' ? 'peer_drop' : rule.conditionType,
    nodeId: node.nodeId ?? '',
    nodeName: node.nodeName,
    title,
  });

  // #707: alert-triggered on-chain response actions — every enabled relayer
  // workflow matching this alert (rule type + minimum severity, outside its
  // cooldown) executes its encoded action (dry-run simulates via eth_call;
  // live dispatches to the relayer service). Fire-and-forget:
  // tryTriggerRelayerWorkflows catches its own errors and must never delay
  // or break alerting.
  void tryTriggerRelayerWorkflows({
    alertId,
    ruleType: rule.conditionType,
    severity: rule.severity,
    nodeId: node.nodeId,
    nodeName: node.nodeName,
    title,
  });
}

// ─────────────────────────────────────────────────────────────
// Issue #505: contract event alerts (rule_type 'contract_event')
//
// The ContractWatchPoller (lib/contract-watches.ts) scans eth_getLogs for
// configured (address, topic0) watches and fires one alert per matching log
// through this engine — same dedup (fingerprint), silence (#496) and
// delivery path as metric-based rules. Contract alerts are not node-scoped:
// node_id stays NULL and there is no auto-resolution (events are one-shot,
// not conditions that "recover").
// ─────────────────────────────────────────────────────────────

export interface ContractEventAlertInput {
  watchId: number | string;
  label: string;
  address: string;
  eventSignature: string | null;
  severity: AlertSeverity;
  /** Sanitised by the caller — treated as hostile RPC output here. */
  txHash: string;
  logIndex: number;
  blockNumber: number;
}

/**
 * Fire one alert for a matched contract log.
 * Returns the new alert id, or null when deduped/silenced.
 * Dedup fingerprint: watch + txHash + logIndex — re-scanning the same range
 * (e.g. after a cursor reset) cannot duplicate the alert.
 */
export async function fireContractEventAlert(
  input: ContractEventAlertInput
): Promise<number | null> {
  const rule: AlertRule = {
    id: `contract_watch:${input.watchId}`,
    name: 'Contract event',
    nodeId: null,
    conditionType: 'contract_event',
    thresholdValue: 0,
    durationMinutes: 0,
    severity: input.severity,
    // 7-day cooldown: even after resolution, a re-scan of the same log within
    // a week does not re-page anyone.
    cooldownMinutes: 7 * 24 * 60,
    restoreThresholdValue: null, // one-shot event — no hysteresis (#668)
    minBreachMinutes: 0,
    expression: null,
    groupBy: [],
    forDurationMinutes: 0,
  };

  const event = input.eventSignature || 'event';
  const node: BreachingNode = {
    nodeId: null,
    nodeName: input.label,
    fingerprintKey: `${input.txHash}:${input.logIndex}`,
    message:
      `${event} emitted by watched contract ${input.address} ` +
      `at block ${input.blockNumber} (tx ${input.txHash}, log #${input.logIndex})`,
    value: input.blockNumber,
  };

  const fingerprint = computeFingerprint(rule.id, rule.conditionType, node.fingerprintKey);

  if (await isSilenced(rule, node, fingerprint)) return null;

  const alertId = await fireAlert(rule, node, fingerprint);
  if (alertId == null) return null;

  logger.info(`[AlertEngine] fired contract_event for watch ${input.watchId}`, {
    label: input.label,
    alertId,
  });
  await deliverFiring(alertId, rule, node);
  return alertId;
}

// ─────────────────────────────────────────────────────────────
// Issue #747: bridge invariant alerts (rule_type 'bridge_invariant')
//
// The BridgeInvariantPoller (lib/bridge-invariants.ts) compares locked
// collateral against minted representation for each configured bridge and
// fires through this engine when the ratio leaves the tolerance band —
// same dedup (fingerprint), silence (#496) and delivery path as every
// other rule. Unlike contract_event, a bridge invariant is a *condition*:
// it can recover, so the poller calls resolveBridgeInvariantAlert when the
// ratio is back inside the band. Alerts are not node-scoped: node_id stays
// NULL.
// ─────────────────────────────────────────────────────────────

export interface BridgeInvariantAlertInput {
  bridgeId: number | string;
  label: string;
  asset: string;
  /** Raw uint256 values as decimal strings — formatted here, never parsed. */
  locked: string;
  minted: string;
  /** minted / locked; Infinity when locked is zero with nonzero minted. */
  ratio: number;
  tolerancePct: number;
  severity: AlertSeverity;
}

/** Fingerprint prefix every alert of one bridge shares. */
function bridgeFingerprintPrefix(bridgeId: number | string): string {
  return `bridge_watch:${bridgeId}:bridge_invariant:`;
}

/**
 * Fire one alert for a bridge whose lock/mint parity left the tolerance
 * band. Returns the new alert id, or null when deduped/silenced. While the
 * breach persists the active-alert dedup in fireAlert suppresses repeats;
 * after a resolution the cooldown (60 min) still applies.
 */
export async function fireBridgeInvariantAlert(
  input: BridgeInvariantAlertInput
): Promise<number | null> {
  const rule: AlertRule = {
    id: `bridge_watch:${input.bridgeId}`,
    name: 'Bridge invariant breach',
    nodeId: null,
    conditionType: 'bridge_invariant',
    thresholdValue: input.tolerancePct,
    durationMinutes: 0,
    severity: input.severity,
    cooldownMinutes: 60,
    restoreThresholdValue: null, // recovery handled by the poller (#668)
    minBreachMinutes: 0,
    expression: null,
    groupBy: [],
    forDurationMinutes: 0,
  };

  const ratio = Number.isFinite(input.ratio) ? input.ratio.toFixed(6) : 'unbounded';
  const node: BreachingNode = {
    nodeId: null,
    nodeName: `${input.label} (${input.asset})`,
    fingerprintKey: String(input.bridgeId),
    message:
      `Bridge invariant broken for ${input.label}: minted ${input.minted} ${input.asset} ` +
      `vs locked collateral ${input.locked} (ratio ${ratio}, ` +
      `tolerance ±${input.tolerancePct}%)`,
    value: Number.isFinite(input.ratio) ? input.ratio : Number.MAX_SAFE_INTEGER,
  };

  const fingerprint = computeFingerprint(rule.id, rule.conditionType, node.fingerprintKey);

  if (await isSilenced(rule, node, fingerprint)) return null;

  const alertId = await fireAlert(rule, node, fingerprint);
  if (alertId == null) return null;

  logger.info(`[AlertEngine] fired bridge_invariant for bridge ${input.bridgeId}`, {
    label: input.label,
    alertId,
  });
  await deliverFiring(alertId, rule, node);
  return alertId;
}

/**
 * Resolve active bridge_invariant alerts for one bridge — called by the
 * poller when the parity ratio is back inside the tolerance band.
 * Returns the number of alerts resolved.
 */
export async function resolveBridgeInvariantAlert(
  bridgeId: number | string
): Promise<number> {
  const res = await query(
    `UPDATE skynet.alerts
        SET status = 'resolved', resolved_at = NOW()
      WHERE status = 'active'
        AND fingerprint LIKE $1
      RETURNING id`,
    [`${bridgeFingerprintPrefix(bridgeId)}%`]
  ).catch((err) => {
    logger.error('[AlertEngine] bridge invariant resolve error',
      err instanceof Error ? err : new Error(String(err)));
    return { rows: [] as any[] };
  });
  return res.rows.length;
}

// ─────────────────────────────────────────────────────────────
// Issue #745: privileged-operation alerts (rule_type 'privileged_op')
//
// The PrivilegedOpsPoller (lib/privileged-ops.ts) scans eth_getLogs for
// proxy upgrades, owner/admin changes, multisig signer changes and critical
// parameter updates on watched ecosystem contracts and fires one alert per
// matching log through this engine — same dedup (fingerprint), silence
// (#496) and delivery path as metric-based rules. Privileged-op alerts are
// not node-scoped: node_id stays NULL and there is no auto-resolution
// (events are one-shot, not conditions that "recover").
// ─────────────────────────────────────────────────────────────

export interface PrivilegedOpAlertInput {
  watchId: number | string;
  label: string;
  address: string;
  /** e.g. 'proxy_upgrade' | 'owner_change' | 'admin_change' | 'signer_change' | 'param_update' */
  opType: string;
  eventSignature: string | null;
  severity: AlertSeverity;
  /** Sanitised by the caller — treated as hostile RPC output here. */
  txHash: string;
  logIndex: number;
  blockNumber: number;
}

/**
 * Fire one alert for a detected privileged operation.
 * Returns the new alert id, or null when deduped/silenced.
 * Dedup fingerprint: watch + txHash + logIndex — re-scanning the same range
 * (e.g. after a cursor reset) cannot duplicate the alert.
 */
export async function firePrivilegedOpAlert(
  input: PrivilegedOpAlertInput
): Promise<number | null> {
  const rule: AlertRule = {
    id: `privileged_op_watch:${input.watchId}`,
    name: 'Privileged operation',
    nodeId: null,
    conditionType: 'privileged_op',
    thresholdValue: 0,
    durationMinutes: 0,
    severity: input.severity,
    // 7-day cooldown: even after resolution, a re-scan of the same log within
    // a week does not re-page anyone.
    cooldownMinutes: 7 * 24 * 60,
    restoreThresholdValue: null, // one-shot event — no hysteresis (#668)
    minBreachMinutes: 0,
    expression: null,
    groupBy: [],
    forDurationMinutes: 0,
  };

  const event = input.eventSignature || 'privileged event';
  const node: BreachingNode = {
    nodeId: null,
    nodeName: input.label,
    fingerprintKey: `${input.txHash}:${input.logIndex}`,
    message:
      `${event} (${input.opType}) emitted by watched contract ${input.address} ` +
      `at block ${input.blockNumber} (tx ${input.txHash}, log #${input.logIndex})`,
    value: input.blockNumber,
  };

  const fingerprint = computeFingerprint(rule.id, rule.conditionType, node.fingerprintKey);

  if (await isSilenced(rule, node, fingerprint)) return null;

  const alertId = await fireAlert(rule, node, fingerprint);
  if (alertId == null) return null;

  logger.info(`[AlertEngine] fired privileged_op for watch ${input.watchId}`, {
    label: input.label,
    opType: input.opType,
    alertId,
  });
  await deliverFiring(alertId, rule, node);
  return alertId;
}

// ─────────────────────────────────────────────────────────────
// Issue #760: multisig stale-approval / signer-liveness alerts
// (rule_type 'multisig_stale_tx' | 'signer_inactive')
//
// The MultisigWatchPoller (lib/multisig-liveness.ts) tracks queued Safe
// transactions (ApproveHash without a matching execution) and per-signer
// on-chain activity for watched multisigs, and fires one alert per stale
// queued tx / inactive signer through this engine — same dedup
// (fingerprint), silence (#496) and delivery path as every other rule.
// One-shot events like privileged ops: node_id stays NULL and there is no
// auto-resolution (staleness "recovers" by execution, which the poller
// records instead of re-firing).
// ─────────────────────────────────────────────────────────────

export interface MultisigAlertInput {
  watchId: number | string;
  label: string;
  safeAddress: string;
  kind: 'stale_tx' | 'signer_inactive';
  severity: AlertSeverity;
  /** stale_tx: the queued Safe tx hash; signer_inactive: the signer address. */
  subject: string;
  /** Whole hours the tx has been queued / the signer has been idle. */
  ageHours: number;
}

/**
 * Fire one alert for a stale queued Safe transaction or an inactive signer.
 * Returns the new alert id, or null when deduped/silenced.
 * Dedup fingerprint: watch + kind + subject — the poller also stamps
 * stale_alerted_at / inactive_alerted_at, so each subject pages once.
 */
export async function fireMultisigAlert(
  input: MultisigAlertInput
): Promise<number | null> {
  const conditionType = input.kind === 'stale_tx' ? 'multisig_stale_tx' : 'signer_inactive';
  const rule: AlertRule = {
    id: `multisig_watch:${input.watchId}`,
    name: input.kind === 'stale_tx' ? 'Stale multisig transaction' : 'Multisig signer inactive',
    nodeId: null,
    conditionType,
    thresholdValue: 0,
    durationMinutes: 0,
    severity: input.severity,
    // 7-day cooldown: a re-scan (cursor reset) cannot re-page anyone.
    cooldownMinutes: 7 * 24 * 60,
    restoreThresholdValue: null, // one-shot event — no hysteresis (#668)
    minBreachMinutes: 0,
    expression: null,
    groupBy: [],
    forDurationMinutes: 0,
  };

  const message =
    input.kind === 'stale_tx'
      ? `Queued Safe transaction ${input.subject} on ${input.label} (${input.safeAddress}) ` +
        `has been awaiting execution for ~${input.ageHours}h without being executed`
      : `Signer ${input.subject} of watched Safe ${input.label} (${input.safeAddress}) ` +
        `has shown no on-chain activity for ~${input.ageHours}h`;

  const node: BreachingNode = {
    nodeId: null,
    nodeName: input.label,
    fingerprintKey: `${input.kind}:${input.subject}`,
    message,
    value: input.ageHours,
  };

  const fingerprint = computeFingerprint(rule.id, rule.conditionType, node.fingerprintKey);

  if (await isSilenced(rule, node, fingerprint)) return null;

  const alertId = await fireAlert(rule, node, fingerprint);
  if (alertId == null) return null;

  logger.info(`[AlertEngine] fired ${conditionType} for watch ${input.watchId}`, {
    label: input.label,
    subject: input.subject,
    alertId,
  });
  await deliverFiring(alertId, rule, node);
  return alertId;
}

// ─────────────────────────────────────────────────────────────
// Generic one-shot event alert (#1158 fork countdown, #1159 watchlist).
// Same path as the reward-shortfall alert above: silences, fingerprint dedupe
// with a long cooldown, then the normal delivery fan-out (clustering, channel
// templates + deep links, runbooks). Not node-scoped; no auto-resolution.
// ─────────────────────────────────────────────────────────────

export interface OneShotAlertInput {
  conditionType: 'upgrade_countdown' | 'watchlist_event';
  /** Short rule label, e.g. "Hard fork countdown". */
  name: string;
  severity: AlertSeverity;
  /** Stable dedupe key; the alert fires once per key inside the cooldown. */
  fingerprintKey: string;
  nodeName: string;
  message: string;
  value?: number;
  /** Default 30 days. */
  cooldownMinutes?: number;
}

/** Returns the new alert id, or null when silenced/deduped. */
export async function fireOneShotAlert(input: OneShotAlertInput): Promise<number | null> {
  const rule: AlertRule = {
    id: `${input.conditionType}:event`,
    name: input.name,
    nodeId: null,
    conditionType: input.conditionType,
    thresholdValue: 0,
    durationMinutes: 0,
    severity: input.severity,
    cooldownMinutes: input.cooldownMinutes ?? 30 * 24 * 60,
    restoreThresholdValue: null,
    minBreachMinutes: 0,
    expression: null,
    groupBy: [],
    forDurationMinutes: 0,
  };
  const node: BreachingNode = {
    nodeId: null,
    nodeName: input.nodeName,
    fingerprintKey: input.fingerprintKey,
    message: input.message,
    value: input.value ?? 0,
  };
  const fingerprint = computeFingerprint(rule.id, rule.conditionType, node.fingerprintKey);
  if (await isSilenced(rule, node, fingerprint)) return null;
  const alertId = await fireAlert(rule, node, fingerprint);
  if (alertId == null) return null;
  logger.info(`[AlertEngine] fired ${rule.conditionType} ${input.fingerprintKey}`, { alertId });
  await deliverFiring(alertId, rule, node);
  return alertId;
}

// ─────────────────────────────────────────────────────────────
// Epic #477: reward shortfall alerts (rule_type 'reward_shortfall')
//
// The reward ledger sync (lib/reward-ledger.ts) compares each masternode's
// actual epoch reward against the uniform-share expectation and fires one
// alert per (address, epoch) shortfall — doubling as a node-health signal
// ("expected ~X, received 0"). One-shot events like privileged ops: no
// auto-resolution, long cooldown so a re-sync of the same epoch cannot
// re-page anyone. Not node-scoped: node_id stays NULL.
// ─────────────────────────────────────────────────────────────

export interface RewardShortfallAlertInput {
  /** 0x-prefixed lowercase coinbase address. */
  address: string;
  epoch: number;
  checkpointBlock: number;
  /** Decimal wei strings — formatted here, never parsed as floats. */
  expectedWei: string;
  actualWei: string;
  /** 0-100. */
  shortfallPct: number;
}

function weiToXdcApprox(wei: string): string {
  try {
    const value = BigInt(wei);
    const whole = value / 10n ** 18n;
    const frac = (value % 10n ** 18n) / 10n ** 14n;
    return frac === 0n ? whole.toString() : `${whole}.${frac.toString().padStart(4, '0').replace(/0+$/, '')}`;
  } catch {
    return wei;
  }
}

/**
 * Fire one alert for an epoch whose actual reward fell short of the
 * expectation. Returns the new alert id, or null when deduped/silenced.
 * Severity: critical when nothing was received at all, warning otherwise.
 */
export async function fireRewardShortfallAlert(
  input: RewardShortfallAlertInput
): Promise<number | null> {
  const zeroPayout = input.actualWei === '0';
  const rule: AlertRule = {
    id: `reward_shortfall:${input.address}`,
    name: 'Reward shortfall',
    nodeId: null,
    conditionType: 'reward_shortfall',
    thresholdValue: input.shortfallPct,
    durationMinutes: 0,
    severity: zeroPayout ? 'critical' : 'warning',
    // 30-day cooldown: a re-sync of the same epoch (or an adjacent one)
    // does not re-page; the (address, epoch) fingerprint dedups repeats.
    cooldownMinutes: 30 * 24 * 60,
    restoreThresholdValue: null, // one-shot event — no hysteresis (#668)
    minBreachMinutes: 0,
    expression: null,
    groupBy: [],
    forDurationMinutes: 0,
  };

  const node: BreachingNode = {
    nodeId: null,
    nodeName: `${input.address.slice(0, 10)}… epoch ${input.epoch}`,
    fingerprintKey: `${input.address}:${input.epoch}`,
    message:
      `Masternode ${input.address} received ${weiToXdcApprox(input.actualWei)} XDC in epoch ` +
      `${input.epoch} (checkpoint block ${input.checkpointBlock}) vs expected ~` +
      `${weiToXdcApprox(input.expectedWei)} XDC — ${input.shortfallPct.toFixed(2)}% shortfall`,
    value: input.shortfallPct,
  };

  const fingerprint = computeFingerprint(rule.id, rule.conditionType, node.fingerprintKey);

  if (await isSilenced(rule, node, fingerprint)) return null;

  const alertId = await fireAlert(rule, node, fingerprint);
  if (alertId == null) return null;

  logger.info(`[AlertEngine] fired reward_shortfall for ${input.address} epoch ${input.epoch}`, {
    shortfallPct: input.shortfallPct,
    alertId,
  });
  await deliverFiring(alertId, rule, node);
  return alertId;
}

// ─────────────────────────────────────────────────────────────
// Issue #433: slashing risk alerts (rule_type 'slashing_risk')
//
// The economic health layer (lib/economic-health.ts) scores each
// validator's slashing risk 0-100 from its penalized status, penalty
// transitions, reward shortfalls and downtime epochs. The API route fires
// one alert per validator when the level turns high/critical — a one-shot
// event like reward shortfalls: no auto-resolution, 24h cooldown so
// repeat reads of the same degraded state do not re-page. Not
// node-scoped: node_id stays NULL.
// ─────────────────────────────────────────────────────────────

export interface SlashingRiskAlertInput {
  /** 0x-prefixed lowercase coinbase address. */
  address: string;
  /** 0-100 risk score from the economic health layer. */
  score: number;
  level: 'high' | 'critical';
  /** Human-readable score contributors from the calculator. */
  reasons: string[];
}

/**
 * Fire one alert for a validator whose slashing risk is high or critical.
 * Returns the new alert id, or null when deduped/silenced. Severity:
 * critical at the 'critical' level, warning at 'high'.
 */
export async function fireSlashingRiskAlert(
  input: SlashingRiskAlertInput
): Promise<number | null> {
  const rule: AlertRule = {
    id: `slashing_risk:${input.address}`,
    name: 'Slashing risk',
    nodeId: null,
    conditionType: 'slashing_risk',
    thresholdValue: input.score,
    durationMinutes: 0,
    severity: input.level === 'critical' ? 'critical' : 'warning',
    // 24h cooldown: re-reads of the same degraded state cannot re-page.
    cooldownMinutes: 24 * 60,
    restoreThresholdValue: null, // one-shot event — no hysteresis
    minBreachMinutes: 0,
    expression: null,
    groupBy: [],
    forDurationMinutes: 0,
  };

  const node: BreachingNode = {
    nodeId: null,
    nodeName: `${input.address.slice(0, 10)}… risk ${input.score}/100`,
    fingerprintKey: `${input.address}:economic-health`,
    message:
      `Masternode ${input.address} slashing risk is ${input.level} (${input.score}/100)` +
      (input.reasons.length > 0 ? ` — ${input.reasons.join('; ')}` : ''),
    value: input.score,
  };

  const fingerprint = computeFingerprint(rule.id, rule.conditionType, node.fingerprintKey);

  if (await isSilenced(rule, node, fingerprint)) return null;

  const alertId = await fireAlert(rule, node, fingerprint);
  if (alertId == null) return null;

  logger.info(`[AlertEngine] fired slashing_risk for ${input.address}`, {
    score: input.score,
    level: input.level,
    alertId,
  });
  await deliverFiring(alertId, rule, node);
  return alertId;
}

// ─────────────────────────────────────────────────────────────
// Issue #758: treasury watch alerts (rule_type 'treasury_config_drift'
// and 'treasury_outflow')
//
// The TreasuryWatchPoller (lib/treasury-watch.ts) tracks labeled
// foundation/ecosystem wallets (migration 161) and fires one alert per
// detected event through this engine — same dedup (fingerprint), silence
// (#496) and delivery path as metric-based rules. Both kinds are one-shot
// events (no auto-resolution) and not node-scoped: node_id stays NULL.
// ─────────────────────────────────────────────────────────────

export interface TreasuryConfigDriftAlertInput {
  walletId: number | string;
  label: string;
  address: string;
  chainId: number;
  /** Human-readable old → new descriptions, one per changed config field. */
  changes: string[];
  severity: AlertSeverity;
  blockNumber: number;
}

/**
 * Fire one alert for a Safe config drift on a watched treasury wallet
 * (owner swap, threshold change, module/guard change).
 * Returns the new alert id, or null when deduped/silenced.
 * Dedup fingerprint: wallet + the observed change set — re-reading the same
 * drifted config (e.g. after a state resync) cannot duplicate the alert.
 */
export async function fireTreasuryConfigDriftAlert(
  input: TreasuryConfigDriftAlertInput
): Promise<number | null> {
  const rule: AlertRule = {
    id: `treasury_wallet:${input.walletId}`,
    name: 'Treasury Safe config drift',
    nodeId: null,
    conditionType: 'treasury_config_drift',
    thresholdValue: 0,
    durationMinutes: 0,
    severity: input.severity,
    // 7-day cooldown: a rediscovery of the same drift does not re-page.
    cooldownMinutes: 7 * 24 * 60,
    restoreThresholdValue: null, // one-shot event — no hysteresis (#668)
    minBreachMinutes: 0,
    expression: null,
    groupBy: [],
    forDurationMinutes: 0,
  };

  const node: BreachingNode = {
    nodeId: null,
    nodeName: input.label,
    fingerprintKey: input.changes.join(' | '),
    message:
      `Safe config changed on watched treasury wallet ${input.label} (${input.address}, ` +
      `chain ${input.chainId}) at block ${input.blockNumber}: ${input.changes.join('; ')}`,
    value: input.blockNumber,
  };

  const fingerprint = computeFingerprint(rule.id, rule.conditionType, node.fingerprintKey);

  if (await isSilenced(rule, node, fingerprint)) return null;

  const alertId = await fireAlert(rule, node, fingerprint);
  if (alertId == null) return null;

  logger.info(`[AlertEngine] fired treasury_config_drift for wallet ${input.walletId}`, {
    label: input.label,
    alertId,
  });
  await deliverFiring(alertId, rule, node);
  return alertId;
}

export interface TreasuryOutflowAlertInput {
  walletId: number | string;
  label: string;
  address: string;
  chainId: number;
  /** Decimal wei strings — formatted here, never parsed as floats. */
  amountWei: string;
  destination: string;
  previousBalanceWei: string;
  newBalanceWei: string;
  severity: AlertSeverity;
  blockNumber: number;
}

/**
 * Fire one alert for a large outflow from a watched treasury wallet.
 * Returns the new alert id, or null when deduped/silenced.
 * Dedup fingerprint: wallet + detection block — one alert per observed
 * balance drop, even across poll cycles.
 */
export async function fireTreasuryOutflowAlert(
  input: TreasuryOutflowAlertInput
): Promise<number | null> {
  const rule: AlertRule = {
    id: `treasury_wallet:${input.walletId}`,
    name: 'Treasury large outflow',
    nodeId: null,
    conditionType: 'treasury_outflow',
    thresholdValue: 0,
    durationMinutes: 0,
    severity: input.severity,
    // 24h cooldown: an outflow straddling two poll cycles does not re-page.
    cooldownMinutes: 24 * 60,
    restoreThresholdValue: null, // one-shot event — no hysteresis (#668)
    minBreachMinutes: 0,
    expression: null,
    groupBy: [],
    forDurationMinutes: 0,
  };

  const node: BreachingNode = {
    nodeId: null,
    nodeName: input.label,
    fingerprintKey: String(input.blockNumber),
    message:
      `Large outflow of ~${weiToXdcApprox(input.amountWei)} XDC from watched treasury ` +
      `wallet ${input.label} (${input.address}, chain ${input.chainId}) to ${input.destination} ` +
      `(balance ${weiToXdcApprox(input.previousBalanceWei)} → ` +
      `${weiToXdcApprox(input.newBalanceWei)} XDC, block ${input.blockNumber})`,
    value: input.blockNumber,
  };

  const fingerprint = computeFingerprint(rule.id, rule.conditionType, node.fingerprintKey);

  if (await isSilenced(rule, node, fingerprint)) return null;

  const alertId = await fireAlert(rule, node, fingerprint);
  if (alertId == null) return null;

  logger.info(`[AlertEngine] fired treasury_outflow for wallet ${input.walletId}`, {
    label: input.label,
    amountWei: input.amountWei,
    alertId,
  });
  await deliverFiring(alertId, rule, node);
  return alertId;
}

// ─────────────────────────────────────────────────────────────
// Issue #676: exchange reserve, whale-flow and dormancy alerts
// (fired by lib/exchange-flows.ts; storage in migration 200)
// ─────────────────────────────────────────────────────────────

export interface ExchangeReserveAlertInput {
  walletId: number | string;
  label: string;
  exchange: string;
  address: string;
  chainId: number;
  /** Decimal wei strings — formatted here, never parsed as floats. */
  previousBalanceWei: string;
  newBalanceWei: string;
  dropPct: number;
  thresholdPct: number;
  severity: AlertSeverity;
  blockNumber: number;
}

/**
 * Fire one alert for a watched exchange wallet whose reserve dropped at or
 * above its configured threshold between consecutive polls. Returns the new
 * alert id, or null when deduped/silenced.
 * Dedup fingerprint: wallet + detection block — one alert per observed drop,
 * even across poll cycles; the 24h cooldown caps a continuous bleed at one
 * page per day per wallet.
 */
export async function fireExchangeReserveAlert(
  input: ExchangeReserveAlertInput
): Promise<number | null> {
  const rule: AlertRule = {
    id: `exchange_wallet:${input.walletId}`,
    name: 'Exchange reserve drop',
    nodeId: null,
    conditionType: 'exchange_reserve',
    thresholdValue: input.thresholdPct,
    durationMinutes: 0,
    severity: input.severity,
    // 24h cooldown: a reserve bleed straddling poll cycles does not re-page.
    cooldownMinutes: 24 * 60,
    restoreThresholdValue: null, // one-shot event — no hysteresis (#668)
    minBreachMinutes: 0,
    expression: null,
    groupBy: [],
    forDurationMinutes: 0,
  };

  const node: BreachingNode = {
    nodeId: null,
    nodeName: input.label,
    fingerprintKey: String(input.blockNumber),
    message:
      `Reserve of exchange wallet ${input.label} (${input.exchange}, ${input.address}, ` +
      `chain ${input.chainId}) dropped ${input.dropPct.toFixed(2)}% (threshold ` +
      `${input.thresholdPct}%): ${weiToXdcApprox(input.previousBalanceWei)} → ` +
      `${weiToXdcApprox(input.newBalanceWei)} XDC at block ${input.blockNumber}`,
    value: input.dropPct,
  };

  const fingerprint = computeFingerprint(rule.id, rule.conditionType, node.fingerprintKey);

  if (await isSilenced(rule, node, fingerprint)) return null;

  const alertId = await fireAlert(rule, node, fingerprint);
  if (alertId == null) return null;

  logger.info(`[AlertEngine] fired exchange_reserve for wallet ${input.walletId}`, {
    label: input.label,
    dropPct: input.dropPct,
    alertId,
  });
  await deliverFiring(alertId, rule, node);
  return alertId;
}

export interface WhaleFlowAlertInput {
  chainId: number;
  txHash: string;
  blockNumber: number;
  fromAddress: string;
  toAddress: string;
  /** Decimal wei string — formatted here, never parsed as a float. */
  amountWei: string;
  flowType: 'exchange_inflow' | 'exchange_outflow' | 'whale_transfer';
  /** "exchange — label" of the watched counterparty wallet, when any. */
  exchangeLabel: string | null;
  severity: AlertSeverity;
}

/**
 * Fire one alert for a detected whale flow. Returns the new alert id, or
 * null when deduped/silenced.
 * Dedup fingerprint: tx hash + flow type — one alert per observed transfer;
 * the events table's dedup key already makes re-scans idempotent.
 */
export async function fireWhaleFlowAlert(
  input: WhaleFlowAlertInput
): Promise<number | null> {
  const rule: AlertRule = {
    id: `whale_flow:${input.chainId}`,
    name: 'Whale flow detected',
    nodeId: null,
    conditionType: 'whale_flow',
    thresholdValue: 0,
    durationMinutes: 0,
    severity: input.severity,
    // 24h cooldown: fingerprint is unique per tx, so this only guards
    // against pathological re-delivery.
    cooldownMinutes: 24 * 60,
    restoreThresholdValue: null, // one-shot event — no hysteresis (#668)
    minBreachMinutes: 0,
    expression: null,
    groupBy: [],
    forDurationMinutes: 0,
  };

  const direction =
    input.flowType === 'exchange_inflow'
      ? `into exchange wallet ${input.exchangeLabel}`
      : input.flowType === 'exchange_outflow'
        ? `out of exchange wallet ${input.exchangeLabel}`
        : 'between non-exchange addresses';

  const node: BreachingNode = {
    nodeId: null,
    nodeName: input.exchangeLabel ?? 'whale transfer',
    fingerprintKey: `${input.txHash}:${input.flowType}`,
    message:
      `Whale flow of ~${weiToXdcApprox(input.amountWei)} XDC ${direction} ` +
      `(chain ${input.chainId}, ${input.fromAddress} → ${input.toAddress}, ` +
      `tx ${input.txHash}, block ${input.blockNumber})`,
    value: input.blockNumber,
  };

  const fingerprint = computeFingerprint(rule.id, rule.conditionType, node.fingerprintKey);

  if (await isSilenced(rule, node, fingerprint)) return null;

  const alertId = await fireAlert(rule, node, fingerprint);
  if (alertId == null) return null;

  logger.info(`[AlertEngine] fired whale_flow ${input.flowType}`, {
    txHash: input.txHash,
    amountWei: input.amountWei,
    alertId,
  });
  await deliverFiring(alertId, rule, node);
  return alertId;
}

export interface DormancyWakeAlertInput {
  watchId: number | string;
  label: string;
  address: string;
  chainId: number;
  dormantAfterDays: number;
  /** ISO timestamp of the previously observed activity. */
  lastActiveAt: string;
  /** Decimal wei string — formatted here, never parsed as a float. */
  amountWei: string;
  destination: string;
  txHash: string;
  severity: AlertSeverity;
  blockNumber: number;
}

/**
 * Fire one alert for a watched address that woke after being dormant for at
 * least dormantAfterDays. Returns the new alert id, or null when
 * deduped/silenced.
 * Dedup fingerprint: watch + wake block; the 7-day cooldown means a newly
 * active address does not re-page on every subsequent send.
 */
export async function fireDormancyWakeAlert(
  input: DormancyWakeAlertInput
): Promise<number | null> {
  const rule: AlertRule = {
    id: `dormancy_watch:${input.watchId}`,
    name: 'Dormant wallet wake',
    nodeId: null,
    conditionType: 'dormancy_wake',
    thresholdValue: input.dormantAfterDays,
    durationMinutes: 0,
    severity: input.severity,
    // 7-day cooldown: a reawakened address transacting again does not re-page.
    cooldownMinutes: 7 * 24 * 60,
    restoreThresholdValue: null, // one-shot event — no hysteresis (#668)
    minBreachMinutes: 0,
    expression: null,
    groupBy: [],
    forDurationMinutes: 0,
  };

  const node: BreachingNode = {
    nodeId: null,
    nodeName: input.label,
    fingerprintKey: String(input.blockNumber),
    message:
      `Dormant wallet ${input.label} (${input.address}, chain ${input.chainId}) woke ` +
      `after >= ${input.dormantAfterDays} days of silence (last activity ` +
      `${input.lastActiveAt}): sent ~${weiToXdcApprox(input.amountWei)} XDC to ` +
      `${input.destination} (tx ${input.txHash}, block ${input.blockNumber})`,
    value: input.blockNumber,
  };

  const fingerprint = computeFingerprint(rule.id, rule.conditionType, node.fingerprintKey);

  if (await isSilenced(rule, node, fingerprint)) return null;

  const alertId = await fireAlert(rule, node, fingerprint);
  if (alertId == null) return null;

  logger.info(`[AlertEngine] fired dormancy_wake for watch ${input.watchId}`, {
    label: input.label,
    alertId,
  });
  await deliverFiring(alertId, rule, node);
  return alertId;
}


// ─────────────────────────────────────────────────────────────
// Issue #668: per-fingerprint condition state (migration 149)
//
// skynet.alert_condition_states tracks, per dedup fingerprint, whether the
// condition is pending (breaching but not yet long enough), firing, or ok —
// plus the flap counters. All helpers degrade gracefully when the table is
// absent (migration not applied): the engine then behaves exactly as before
// #668 (fire immediately, resolve immediately, no flap suppression).
// ─────────────────────────────────────────────────────────────

export interface ConditionState {
  fingerprint: string;
  ruleId: string;
  conditionType: string;
  nodeKey: string | null;
  state: 'pending' | 'firing' | 'ok';
  firstBreachedAt: Date;
  stateChangedAt: Date;
  lastValue: number | null;
  flapCount: number;
  flapWindowStartedAt: Date | null;
  suppressedUntil: Date | null;
}

function isStateTableMissing(err: any): boolean {
  return !!err?.message?.includes('alert_condition_states');
}

async function loadConditionStates(ruleId: string): Promise<Map<string, ConditionState>> {
  const states = new Map<string, ConditionState>();
  try {
    const res = await query(`
      SELECT fingerprint, rule_id, condition_type, node_key, state,
             first_breached_at, state_changed_at, last_value,
             flap_count, flap_window_started_at, suppressed_until
      FROM skynet.alert_condition_states
      WHERE rule_id = $1
    `, [ruleId]);
    for (const r of res.rows as any[]) {
      states.set(r.fingerprint, {
        fingerprint: r.fingerprint,
        ruleId: r.rule_id,
        conditionType: r.condition_type,
        nodeKey: r.node_key ?? null,
        state: r.state,
        firstBreachedAt: new Date(r.first_breached_at),
        stateChangedAt: new Date(r.state_changed_at),
        lastValue: r.last_value != null ? Number(r.last_value) : null,
        flapCount: Number(r.flap_count ?? 0),
        flapWindowStartedAt: r.flap_window_started_at ? new Date(r.flap_window_started_at) : null,
        suppressedUntil: r.suppressed_until ? new Date(r.suppressed_until) : null,
      });
    }
  } catch (err: any) {
    if (!isStateTableMissing(err)) {
      logger.error('[AlertEngine] condition state load error',
        err instanceof Error ? err : new Error(String(err)));
    }
  }
  return states;
}

async function saveConditionState(st: ConditionState): Promise<void> {
  try {
    await query(`
      INSERT INTO skynet.alert_condition_states
        (fingerprint, rule_id, condition_type, node_key, state,
         first_breached_at, state_changed_at, last_value,
         flap_count, flap_window_started_at, suppressed_until, updated_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
      ON CONFLICT (fingerprint) DO UPDATE SET
        state = EXCLUDED.state,
        first_breached_at = EXCLUDED.first_breached_at,
        state_changed_at = EXCLUDED.state_changed_at,
        last_value = EXCLUDED.last_value,
        flap_count = EXCLUDED.flap_count,
        flap_window_started_at = EXCLUDED.flap_window_started_at,
        suppressed_until = EXCLUDED.suppressed_until,
        updated_at = NOW()
    `, [
      st.fingerprint,
      st.ruleId,
      st.conditionType,
      st.nodeKey,
      st.state,
      st.firstBreachedAt,
      st.stateChangedAt,
      st.lastValue,
      st.flapCount,
      st.flapWindowStartedAt,
      st.suppressedUntil,
    ]);
  } catch (err: any) {
    if (!isStateTableMissing(err)) {
      logger.error('[AlertEngine] condition state save error',
        err instanceof Error ? err : new Error(String(err)),
        { fingerprint: st.fingerprint });
    }
  }
}

/** Resolve any active alert for a fingerprint (flap suppression takes it quiet). */
async function suppressActiveAlert(fingerprint: string): Promise<void> {
  await query(`
    UPDATE skynet.alerts
    SET status = 'resolved', resolved_at = NOW()
    WHERE fingerprint = $1 AND status = 'active'
  `, [fingerprint]).catch(() => {});
}

// ─────────────────────────────────────────────────────────────
// Main evaluation loop
// ─────────────────────────────────────────────────────────────

export interface RunAlertEngineOptions {
  /**
   * #1140/#1162/#1169: true evaluates ONLY the consensus-event rule types and
   * skips the shared tail work (retention, cluster sweep, runbook tick).
   * false/omitted evaluates every OTHER rule type — consensus rules need RPC
   * calls and run from the default-OFF ConsensusAlerts job instead.
   */
  onlyConsensus?: boolean;
}

export async function runAlertEngine(options: RunAlertEngineOptions = {}): Promise<EngineRunSummary> {
  const onlyConsensus = options.onlyConsensus === true;
  let rules = await loadRules();
  if (rules.length === 0) {
    // Bootstrap-only path: no DB rules yet — preserve env-var behavior
    // until the seed migration lands.
    rules = buildBootstrapRules();
  }
  rules = rules.filter((r) => isConsensusAlertType(r.conditionType) === onlyConsensus);

  // #496: evaluate node_offline rules first so a node_offline alert fired
  // this run immediately inhibits the same node's peer/sync checks below.
  rules = [...rules].sort((a, b) =>
    (a.conditionType === 'node_offline' ? 0 : 1) -
    (b.conditionType === 'node_offline' ? 0 : 1)
  );

  const summary: EngineRunSummary = {
    rulesEvaluated: 0,
    totalNewAlerts: 0,
    resolved: 0,
    results: [],
  };

  // Fetch latest samples once per run; shared by all sample-based rules.
  let samples: NodeSample[] | undefined;
  const getSamples = async (): Promise<NodeSample[]> => {
    if (!samples) samples = await getLatestSamples();
    return samples;
  };

  for (const rule of rules) {
    let newAlerts = 0;
    let skipped = 0;

    try {
      const ruleSamples = (SAMPLE_BASED_CONDITIONS.includes(rule.conditionType) ||
                           rule.conditionType === 'composite') && !rule.nodeId
        ? await getSamples()
        : undefined;
      // #1140/#1162/#1169 — consensus-event rules: measured/unmeasured
      // contract. An unmeasured input fires nothing and touches no state.
      let consensusEval: ConsensusEvaluation | undefined;
      let breaching: BreachingNode[];
      if (isConsensusAlertType(rule.conditionType)) {
        const ev = await evaluateConsensusRule(
          {
            conditionType: rule.conditionType,
            thresholdValue: rule.thresholdValue,
            durationMinutes: rule.durationMinutes,
          },
          defaultConsensusInputs
        );
        if (!ev.measured) {
          logger.warn(`[AlertEngine] ${rule.conditionType} skipped, input unmeasured`, {
            rule: rule.name,
            reason: ev.reason,
          });
          summary.results.push({ rule: rule.name, newAlerts: 0, skipped: 0, unmeasured: ev.reason });
          continue;
        }
        consensusEval = ev.value;
        breaching = ev.value.candidates.map((c) => ({ nodeId: null, ...c }));
      } else {
        breaching = await findBreachingNodes(rule, ruleSamples);
      }
      const fingerprints = new Set<string>();

      // #668 — per-fingerprint condition state for hysteresis,
      // minimum time-in-state and flap suppression. #640's
      // for_duration_minutes is the same knob for composite rules —
      // the longer of the two wins.
      const now = new Date();
      const minBreachMs =
        safeInt(Math.max(rule.minBreachMinutes, rule.forDurationMinutes), 0) * 60_000;
      const flapCfg = getFlapConfig();
      const states = await loadConditionStates(rule.id);

      // Lazily-fetched samples for hysteresis-band recovery checks (used
      // when this rule's samples weren't shared above, e.g. node-scoped rules).
      let bandSamples: NodeSample[] | undefined = ruleSamples;
      const getBandSample = async (nodeKey: string | null): Promise<NodeSample | undefined> => {
        if (!nodeKey) return undefined;
        if (!bandSamples) bandSamples = await getLatestSamples(rule.nodeId);
        const sample = bandSamples.find(s => s.nodeId === nodeKey);
        if (!sample) return undefined;
        // Stale metrics cannot prove an ongoing breach — treat as recovered
        // (node_offline reasons about last_heartbeat instead of metrics).
        if (rule.conditionType !== 'node_offline' &&
            (!sample.lastMetricAt ||
             now.getTime() - sample.lastMetricAt.getTime() > METRIC_FRESHNESS_MS)) {
          return undefined;
        }
        return sample;
      };

      for (const node of breaching) {
        const fingerprint = computeFingerprint(rule.id, rule.conditionType, node.fingerprintKey);
        fingerprints.add(fingerprint);

        // #496 — silences + inhibition drop the candidate BEFORE any
        // insert or notification. The fingerprint stays in the recovery
        // set so an already-active alert is not resolved while silenced.
        if (await isSilenced(rule, node, fingerprint) || await isInhibited(rule, node)) {
          skipped++;
          continue;
        }

        const st = states.get(fingerprint);

        // #668 — flap suppression: the condition flapped recently; stay
        // quiet until it has been stable for the suppression window.
        if (st?.suppressedUntil && st.suppressedUntil.getTime() > now.getTime()) {
          skipped++;
          continue;
        }

        if (st && st.state === 'firing') {
          // Already firing — dedup inside fireAlert suppresses repeat pages.
          const alertId = await fireAlert(rule, node, fingerprint);
          if (alertId == null) {
            skipped++;
            continue;
          }
          await saveConditionState({ ...st, lastValue: node.value });
          newAlerts++;
          recordAlertFired(rule.severity); // #501
          logger.info(`[AlertEngine] fired ${rule.conditionType} on ${node.nodeName}`, {
            rule: rule.name,
            alertId,
          });
          await deliverFiring(alertId, rule, node);
          continue;
        }

        // #668 — minimum time-in-state: a fresh breach must hold for
        // min_breach_minutes before it may fire (pending state).
        const firstBreachedAt = st?.state === 'pending' ? st.firstBreachedAt : now;
        if (now.getTime() - firstBreachedAt.getTime() < minBreachMs) {
          await saveConditionState({
            fingerprint,
            ruleId: rule.id,
            conditionType: rule.conditionType,
            nodeKey: node.fingerprintKey,
            state: 'pending',
            firstBreachedAt,
            stateChangedAt: st?.stateChangedAt ?? now,
            lastValue: node.value,
            flapCount: st?.flapCount ?? 0,
            flapWindowStartedAt: st?.flapWindowStartedAt ?? null,
            suppressedUntil: null,
          });
          skipped++;
          continue;
        }

        // Transition into firing — count it for flap detection (#668).
        const flap = recordFlapTransition(
          {
            flapCount: st?.flapCount ?? 0,
            flapWindowStartedAt: st?.flapWindowStartedAt ?? null,
          },
          flapCfg,
          now
        );
        if (flap.suppressedUntil) {
          logger.warn(
            `[AlertEngine] flapping detected for ${rule.conditionType} on ${node.nodeName}; ` +
            `suppressed until ${flap.suppressedUntil.toISOString()}`,
            { rule: rule.name, transitions: flapCfg.maxTransitions }
          );
          await saveConditionState({
            fingerprint,
            ruleId: rule.id,
            conditionType: rule.conditionType,
            nodeKey: node.fingerprintKey,
            state: 'ok',
            firstBreachedAt: now,
            stateChangedAt: now,
            lastValue: node.value,
            flapCount: flap.flapCount,
            flapWindowStartedAt: flap.flapWindowStartedAt,
            suppressedUntil: flap.suppressedUntil,
          });
          await suppressActiveAlert(fingerprint);
          skipped++;
          continue;
        }

        const alertId = await fireAlert(rule, node, fingerprint);
        if (alertId == null) {
          // Deduped (active alert or cooldown) — the condition is still
          // logically firing, so keep the state machine in sync.
          await saveConditionState({
            fingerprint,
            ruleId: rule.id,
            conditionType: rule.conditionType,
            nodeKey: node.fingerprintKey,
            state: 'firing',
            firstBreachedAt,
            stateChangedAt: st?.stateChangedAt ?? now,
            lastValue: node.value,
            flapCount: flap.flapCount,
            flapWindowStartedAt: flap.flapWindowStartedAt,
            suppressedUntil: null,
          });
          skipped++;
          continue;
        }

        await saveConditionState({
          fingerprint,
          ruleId: rule.id,
          conditionType: rule.conditionType,
          nodeKey: node.fingerprintKey,
          state: 'firing',
          firstBreachedAt,
          stateChangedAt: now,
          lastValue: node.value,
          flapCount: flap.flapCount,
          flapWindowStartedAt: flap.flapWindowStartedAt,
          suppressedUntil: null,
        });
        newAlerts++;
        recordAlertFired(rule.severity); // #501
        logger.info(`[AlertEngine] fired ${rule.conditionType} on ${node.nodeName}`, {
          rule: rule.name,
          alertId,
        });
        await deliverFiring(alertId, rule, node);
      }

      // #668 — recovery pass: states that stopped breaching since the last
      // run. Hysteresis keeps a firing alert active while the value sits in
      // the dead band between threshold_value and restore_threshold_value.
      for (const [fingerprint, st] of states) {
        if (fingerprints.has(fingerprint)) continue; // still breaching

        // Suppressed conditions settle quietly without further flap counting.
        if (st.suppressedUntil && st.suppressedUntil.getTime() > now.getTime()) {
          if (st.state !== 'ok') {
            await saveConditionState({ ...st, state: 'ok', stateChangedAt: now });
          }
          continue;
        }

        // #1140/#1162/#1169 — hysteresis for consensus rules: hold a firing
        // alert while its current value sits in the dead band.
        if (st.state === 'firing' &&
            rule.restoreThresholdValue != null &&
            consensusEval &&
            isConsensusAlertType(rule.conditionType)) {
          const current = st.nodeKey ? consensusEval.currentValues[st.nodeKey] : undefined;
          if (current != null &&
              holdsInDeadBand(rule.conditionType, rule.restoreThresholdValue, current)) {
            fingerprints.add(fingerprint);
            continue;
          }
        }

        // #1149 — clock_skew hysteresis: hold while |median offset| is still
        // above restore_threshold_value (needs enough samples to judge).
        if (st.state === 'firing' &&
            rule.restoreThresholdValue != null &&
            rule.conditionType === 'clock_skew' &&
            st.nodeKey) {
          const res = await clockOffsetMedians(query, Math.max(5, safeInt(rule.durationMinutes, 5)), st.nodeKey);
          const r = res.rows[0];
          if (r && Number(r.samples) >= MIN_CLOCK_SKEW_SAMPLES &&
              Math.abs(Number(r.median_ms)) > rule.restoreThresholdValue) {
            fingerprints.add(fingerprint);
            continue;
          }
        }

        if (st.state === 'firing' &&
            rule.restoreThresholdValue != null &&
            SAMPLE_BASED_CONDITIONS.includes(rule.conditionType)) {
          const sample = await getBandSample(st.nodeKey);
          if (sample && !evaluateRestore(rule.conditionType, rule.restoreThresholdValue, sample, now)) {
            // In the hysteresis dead band — stays firing, do not resolve.
            fingerprints.add(fingerprint);
            continue;
          }
        }

        if (st.state === 'firing') {
          // Recovered — count the firing->ok transition for flap detection.
          const flap = recordFlapTransition(st, flapCfg, now);
          if (flap.suppressedUntil) {
            logger.warn(
              `[AlertEngine] flapping detected for ${rule.conditionType} (fingerprint ${fingerprint}); ` +
              `suppressed until ${flap.suppressedUntil.toISOString()}`,
              { rule: rule.name, transitions: flapCfg.maxTransitions }
            );
          }
          await saveConditionState({
            ...st,
            state: 'ok',
            stateChangedAt: now,
            flapCount: flap.flapCount,
            flapWindowStartedAt: flap.flapWindowStartedAt,
            suppressedUntil: flap.suppressedUntil,
          });
        } else if (st.state === 'pending') {
          // Breach cleared before it could fire — no notification, no flap.
          await saveConditionState({ ...st, state: 'ok', stateChangedAt: now });
        }
      }

      summary.resolved += await resolveRecovered(rule, fingerprints);
    } catch (err: any) {
      logger.error(`[AlertEngine] rule evaluation failed`,
        err instanceof Error ? err : new Error(String(err)),
        { rule: rule.name, condition: rule.conditionType });
      continue;
    }

    summary.rulesEvaluated++;
    summary.totalNewAlerts += newAlerts;
    summary.results.push({ rule: rule.name, newAlerts, skipped });
  }

  // The consensus-only pass shares nothing below with the main loop.
  if (onlyConsensus) return summary;

  // Retention: settled states only matter for flap counting; prune them
  // once they are far older than any plausible flap window. Best-effort.
  await query(`
    DELETE FROM skynet.alert_condition_states
    WHERE state = 'ok' AND state_changed_at < NOW() - INTERVAL '1 day'
  `).catch(() => {});

  // #749: resolve grouped incidents whose member alerts have all resolved.
  await sweepResolvedClusters();

  // #751: runbook scheduler rides the alert loop — resume runs whose wait
  // window elapsed and abort approvals that timed out. Best-effort: a
  // runbook failure must never fail the alert run.
  try {
    await tickRunbooks();
  } catch (err: any) {
    logger.error('[AlertEngine] runbook tick error',
      err instanceof Error ? err : new Error(String(err)));
  }

  recordAlertEngineRun(true); // #501
  return summary;
}

// ─────────────────────────────────────────────────────────────
// Scheduler — run engine on an interval
// ─────────────────────────────────────────────────────────────

let _engineInterval: NodeJS.Timeout | null = null;
// #449: without a re-entrancy guard a hung DB makes 60s ticks queue up
// indefinitely — each interval fires while the previous run is still stuck.
let _tickInFlight = false;

export function startAlertEngine(intervalMs = 60_000): void {
  if (_engineInterval) return; // already running
  const tick = (label = 'tick'): void => {
    if (_tickInFlight) return; // previous run still in flight — skip this tick
    _tickInFlight = true;
    runAlertEngine()
      .then(() => reportJobRun('AlertTriggerEngine', true)) // #375
      .catch(err => {
        reportJobRun('AlertTriggerEngine', false, err); // #375
        recordAlertEngineRun(false); // #501
        logger.error(`[AlertEngine] ${label} error`, err instanceof Error ? err : new Error(String(err)));
      })
      .finally(() => { _tickInFlight = false; });
  };
  _engineInterval = setInterval(() => tick(), intervalMs);
  // Run immediately on start
  tick('initial run');
  logger.info(`[AlertEngine] canonical engine started, interval=${intervalMs}ms`);
}

export function stopAlertEngine(): void {
  if (_engineInterval) {
    clearInterval(_engineInterval);
    _engineInterval = null;
  }
}
