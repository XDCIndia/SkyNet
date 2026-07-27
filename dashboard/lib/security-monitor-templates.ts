/**
 * Issue #687 — Security monitor template library.
 *
 * A curated library of ready-made alert-rule templates for common security
 * and availability monitors. Each template instantiates into a create
 * payload for skynet.alert_rules (the canonical alert engine, #498), so an
 * operator can stand up a vetted monitor with one POST instead of hand-
 * tuning thresholds:
 *
 *   1. SECURITY_MONITOR_TEMPLATES — curated, versioned in git (mirrors the
 *      CLIENT_CVE_REGISTRY pattern). Thresholds are fleet-agnostic defaults;
 *      operators override per instantiation.
 *   2. instantiateMonitorTemplate() — pure: validates the template id and
 *      operator overrides, and produces the alert-rule payload. Bounds are
 *      enforced here so a template can never mint a rule the alert-rules
 *      API schema would reject (duration 1–1440 min, positive threshold,
 *      name <= 100 chars).
 *   3. validateMonitorTemplateLibrary() — integrity invariants over the
 *      whole library, exercised by the unit tests: unique ids, engine-
 *      supported condition types, sane thresholds.
 *
 * Surfacing: GET /api/v1/security/monitor-templates lists the library;
 * POST /api/v1/security/monitor-templates instantiates a template into a
 * live skynet.alert_rules row.
 */

import type { AlertSeverity } from './alert-engine';

/**
 * Condition types a template may use. Kept to the subset accepted by the
 * alert-rules API schema (/api/v1/alerts/rules) minus 'composite' (a
 * composite template would need a per-fleet expression, which a static
 * template cannot sensibly ship).
 */
export type MonitorConditionType =
  | 'node_offline'
  | 'sync_behind'
  | 'disk_usage'
  | 'peer_count'
  | 'cpu_usage'
  | 'memory_usage'
  | 'stale_client_version'
  | 'stall_risk';

export const MONITOR_CONDITION_TYPES: readonly MonitorConditionType[] = [
  'node_offline',
  'sync_behind',
  'disk_usage',
  'peer_count',
  'cpu_usage',
  'memory_usage',
  'stale_client_version',
  'stall_risk',
];

export type MonitorTemplateCategory =
  | 'availability'
  | 'security'
  | 'consensus'
  | 'performance';

export const MONITOR_TEMPLATE_CATEGORIES: readonly MonitorTemplateCategory[] = [
  'availability',
  'security',
  'consensus',
  'performance',
];

export interface SecurityMonitorTemplate {
  /** Stable kebab-case identifier, unique across the library. */
  id: string;
  name: string;
  description: string;
  category: MonitorTemplateCategory;
  severity: AlertSeverity;
  conditionType: MonitorConditionType;
  /** Engine threshold semantics: 'above' fires when value >= threshold. */
  thresholdValue: number;
  durationMinutes: number;
  /** #668 hysteresis restore threshold, when a dead band makes sense. */
  restoreThresholdValue?: number;
  /** #668 minimum time-in-state before firing. */
  minBreachMinutes?: number;
  /** Why this monitor matters — the security rationale for the operator. */
  rationale: string;
  /** Lower/upper bounds accepted for threshold overrides. */
  thresholdBounds: { min: number; max: number };
}

/**
 * The curated template library. Every entry is a security/availability
 * monitor an XDC node operator plausibly wants from day one; thresholds are
 * deliberately conservative defaults (warn early) and tunable per
 * instantiation.
 */
export const SECURITY_MONITOR_TEMPLATES: SecurityMonitorTemplate[] = [
  {
    id: 'node-offline-critical',
    name: 'Node offline',
    description: 'Fires when a monitored node misses heartbeats for the duration window.',
    category: 'availability',
    severity: 'critical',
    conditionType: 'node_offline',
    thresholdValue: 1,
    durationMinutes: 5,
    rationale:
      'A silent validator stops signing blocks; prolonged absence risks penalty and weakens finality. Five minutes filters brief restarts.',
    thresholdBounds: { min: 1, max: 60 },
  },
  {
    id: 'sync-stall-warning',
    name: 'Sync stall risk',
    description: 'Fires when the stall predictor flags a node at risk of stalling.',
    category: 'consensus',
    severity: 'warning',
    conditionType: 'stall_risk',
    thresholdValue: 70,
    durationMinutes: 10,
    rationale:
      'A stalled validator misses its signing rounds. Catching a deteriorating sync before a full stall avoids penalties.',
    thresholdBounds: { min: 50, max: 100 },
  },
  {
    id: 'sync-behind-warning',
    name: 'Falling behind the fleet',
    description: 'Fires when a node trails the fleet max height by more than the threshold blocks.',
    category: 'consensus',
    severity: 'warning',
    conditionType: 'sync_behind',
    thresholdValue: 20,
    durationMinutes: 10,
    restoreThresholdValue: 10,
    rationale:
      'A node that drifts behind the canonical head validates on stale state and may sign conflicting votes during reorgs.',
    thresholdBounds: { min: 5, max: 500 },
  },
  {
    id: 'low-peer-count',
    name: 'Low peer count',
    description: 'Fires when a node drops below the threshold of connected peers.',
    category: 'security',
    severity: 'warning',
    conditionType: 'peer_count',
    thresholdValue: 5,
    durationMinutes: 15,
    rationale:
      'A sparsely connected node is easier to eclipse and partitions away from honest peers; low connectivity is a classic isolation-attack precursor.',
    thresholdBounds: { min: 1, max: 50 },
  },
  {
    id: 'disk-usage-warning',
    name: 'Disk usage high',
    description: 'Fires when disk usage exceeds the threshold percent.',
    category: 'availability',
    severity: 'warning',
    conditionType: 'disk_usage',
    thresholdValue: 85,
    durationMinutes: 30,
    restoreThresholdValue: 80,
    rationale:
      'A full disk halts chaindata writes and corrupts databases. Warning at 85% leaves time to prune or expand before the node dies.',
    thresholdBounds: { min: 50, max: 99 },
  },
  {
    id: 'disk-usage-critical',
    name: 'Disk usage critical',
    description: 'Fires when disk usage exceeds the threshold percent — imminent failure.',
    category: 'availability',
    severity: 'critical',
    conditionType: 'disk_usage',
    thresholdValue: 95,
    durationMinutes: 10,
    restoreThresholdValue: 90,
    rationale:
      'At 95% the node is one snapshot import or log burst away from a halted database; page immediately.',
    thresholdBounds: { min: 50, max: 99 },
  },
  {
    id: 'cpu-usage-sustained',
    name: 'Sustained high CPU',
    description: 'Fires when CPU stays above the threshold percent for the duration window.',
    category: 'performance',
    severity: 'warning',
    conditionType: 'cpu_usage',
    thresholdValue: 90,
    durationMinutes: 30,
    restoreThresholdValue: 75,
    minBreachMinutes: 10,
    rationale:
      'Sustained saturation delays block processing and signing. A 10-minute breach requirement filters sync-import bursts.',
    thresholdBounds: { min: 50, max: 100 },
  },
  {
    id: 'memory-usage-high',
    name: 'Memory pressure',
    description: 'Fires when memory usage exceeds the threshold percent.',
    category: 'performance',
    severity: 'warning',
    conditionType: 'memory_usage',
    thresholdValue: 90,
    durationMinutes: 15,
    restoreThresholdValue: 80,
    rationale:
      'OOM kills take validators down without warning; memory pressure is the earliest observable signal.',
    thresholdBounds: { min: 50, max: 99 },
  },
  {
    id: 'stale-client-version',
    name: 'Stale client version',
    description: 'Fires when a node runs a client build older than the newest observed in the fleet.',
    category: 'security',
    severity: 'warning',
    conditionType: 'stale_client_version',
    thresholdValue: 1,
    durationMinutes: 60,
    rationale:
      'Security fixes ship in client releases; lagging builds stay exposed to known CVEs (see lib/client-cve-monitor).',
    thresholdBounds: { min: 1, max: 10 },
  },
];

// ─────────────────────────────────────────────────────────────
// Pure helpers (unit-tested)
// ─────────────────────────────────────────────────────────────

export function getMonitorTemplate(id: string): SecurityMonitorTemplate | null {
  return SECURITY_MONITOR_TEMPLATES.find((t) => t.id === id) ?? null;
}

export interface MonitorTemplateOverrides {
  name?: string;
  thresholdValue?: number;
  durationMinutes?: number;
  severity?: AlertSeverity;
  nodeId?: string;
  isActive?: boolean;
}

/** Payload shape accepted by POST /api/v1/alerts/rules (create schema). */
export interface AlertRulePayload {
  name: string;
  description: string;
  nodeId?: string;
  conditionType: MonitorConditionType;
  thresholdValue: number;
  durationMinutes: number;
  severity: AlertSeverity;
  isActive: boolean;
  restoreThresholdValue?: number | null;
  minBreachMinutes?: number;
}

export type InstantiateResult =
  | { ok: true; payload: AlertRulePayload }
  | { ok: false; error: string };

/**
 * Instantiate a template into an alert-rule create payload. Overrides are
 * validated against the template's bounds and the alert-rules API schema
 * limits — a template must never mint a rule the engine would reject.
 */
export function instantiateMonitorTemplate(
  id: string,
  overrides: MonitorTemplateOverrides = {},
): InstantiateResult {
  const template = getMonitorTemplate(id);
  if (!template) return { ok: false, error: `unknown template "${id}"` };

  const thresholdValue = overrides.thresholdValue ?? template.thresholdValue;
  if (
    !Number.isFinite(thresholdValue) ||
    thresholdValue < template.thresholdBounds.min ||
    thresholdValue > template.thresholdBounds.max
  ) {
    return {
      ok: false,
      error: `thresholdValue must be within ${template.thresholdBounds.min}-${template.thresholdBounds.max} for template "${id}"`,
    };
  }

  const durationMinutes = overrides.durationMinutes ?? template.durationMinutes;
  if (!Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 1440) {
    return { ok: false, error: 'durationMinutes must be an integer between 1 and 1440' };
  }

  const name = overrides.name ?? template.name;
  if (name.trim().length === 0 || name.length > 100) {
    return { ok: false, error: 'name must be 1-100 characters' };
  }

  const severity = overrides.severity ?? template.severity;
  if (!['critical', 'warning', 'info'].includes(severity)) {
    return { ok: false, error: `invalid severity "${String(severity)}"` };
  }

  return {
    ok: true,
    payload: {
      name,
      description: template.description,
      ...(overrides.nodeId ? { nodeId: overrides.nodeId } : {}),
      conditionType: template.conditionType,
      thresholdValue,
      durationMinutes,
      severity,
      isActive: overrides.isActive ?? true,
      ...(template.restoreThresholdValue !== undefined
        ? { restoreThresholdValue: template.restoreThresholdValue }
        : {}),
      ...(template.minBreachMinutes !== undefined ? { minBreachMinutes: template.minBreachMinutes } : {}),
    },
  };
}

/** Library-wide integrity invariants, exercised by the unit tests. */
export function validateMonitorTemplateLibrary(): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const t of SECURITY_MONITOR_TEMPLATES) {
    if (!/^[a-z0-9-]+$/.test(t.id)) errors.push(`${t.id}: id must be kebab-case`);
    if (seen.has(t.id)) errors.push(`${t.id}: duplicate template id`);
    seen.add(t.id);
    if (!MONITOR_CONDITION_TYPES.includes(t.conditionType)) {
      errors.push(`${t.id}: unsupported condition type "${t.conditionType}"`);
    }
    if (!MONITOR_TEMPLATE_CATEGORIES.includes(t.category)) {
      errors.push(`${t.id}: unsupported category "${t.category}"`);
    }
    if (!['critical', 'warning', 'info'].includes(t.severity)) {
      errors.push(`${t.id}: invalid severity "${t.severity}"`);
    }
    if (t.name.trim().length === 0 || t.name.length > 100) errors.push(`${t.id}: name must be 1-100 chars`);
    if (!Number.isInteger(t.durationMinutes) || t.durationMinutes < 1 || t.durationMinutes > 1440) {
      errors.push(`${t.id}: durationMinutes out of range`);
    }
    if (t.thresholdBounds.min > t.thresholdBounds.max) {
      errors.push(`${t.id}: threshold bounds inverted`);
    }
    if (t.thresholdValue < t.thresholdBounds.min || t.thresholdValue > t.thresholdBounds.max) {
      errors.push(`${t.id}: default threshold outside its own bounds`);
    }
    if (t.restoreThresholdValue !== undefined && t.restoreThresholdValue < 0) {
      errors.push(`${t.id}: negative restore threshold`);
    }
    if (t.rationale.trim().length === 0) errors.push(`${t.id}: rationale is required`);
  }
  return { valid: errors.length === 0, errors };
}
