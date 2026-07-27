/**
 * Issue #730: Node config drift detection vs fleet baseline.
 *
 * The agent (agent/drift.go) diffs each node's effective runtime config
 * against a declared desired-state baseline and attaches a `config_drift`
 * section to its heartbeat:
 *
 *   {
 *     checked_at, baseline_version, role?, ok,
 *     items: [{ field, expected, actual, severity }]
 *   }
 *
 * This module persists those reports (latest status upsert + append-only
 * history on drift-signature change) and fires deduped alerts into
 * skynet.alerts (rule_type 'config_drift'). Severity is the worst drifted
 * field class — a chain config hash mismatch is critical, gcmode / RPC
 * module / port / gas-target drift is warning, cosmetic flag drift is info.
 * Alerts auto-resolve when the node matches its baseline again.
 *
 * Storage: migration 181 (skynet.node_config_drift +
 * skynet.node_config_drift_history).
 */

import { createHash } from 'crypto';
import { z } from 'zod';

export const CONFIG_DRIFT_RULE_TYPE = 'config_drift';

export type DriftSeverity = 'info' | 'warning' | 'critical';

export interface DriftItem {
  field: string;
  expected: string;
  actual: string;
  severity: DriftSeverity;
}

/** Wire format of the agent's config_drift heartbeat section (snake_case). */
export const configDriftSchema = z.object({
  checked_at: z.string().datetime({ offset: true }),
  baseline_version: z.number().int().positive(),
  role: z.string().max(100).optional(),
  ok: z.boolean(),
  items: z
    .array(
      z.object({
        field: z.string().min(1).max(120),
        expected: z.string().max(500),
        actual: z.string().max(500),
        severity: z.enum(['info', 'warning', 'critical']),
      })
    )
    .max(200),
});

export type ConfigDriftPayload = z.infer<typeof configDriftSchema>;

type QueryFn = (
  text: string,
  params?: unknown[]
) => Promise<{ rows: any[]; rowCount?: number | null }>;

/**
 * Canonical string for one drift report's item set, independent of item
 * order. Used both for change detection (history rows are only written when
 * the signature changes) and for the alert fingerprint.
 */
export function driftSignature(items: DriftItem[]): string {
  const canonical = items
    .map((i) => ({ field: i.field, expected: i.expected, actual: i.actual }))
    .sort((a, b) => a.field.localeCompare(b.field));
  return JSON.stringify(canonical);
}

/** Worst severity across the drifted fields; critical outranks warning outranks info. */
export function maxSeverity(items: DriftItem[]): DriftSeverity {
  if (items.some((i) => i.severity === 'critical')) return 'critical';
  if (items.some((i) => i.severity === 'warning')) return 'warning';
  return 'info';
}

/** Human-readable diff attached to the alert message, worst first. */
export function humanReadableDiff(items: DriftItem[]): string {
  const rank: Record<DriftSeverity, number> = { critical: 0, warning: 1, info: 2 };
  return [...items]
    .sort((a, b) => rank[a.severity] - rank[b.severity] || a.field.localeCompare(b.field))
    .map((i) => `${i.field}: expected "${i.expected}", got "${i.actual}" (${i.severity})`)
    .join('\n');
}

export interface RecordDriftResult {
  /** True when the drift signature changed since the previous report. */
  changed: boolean;
  /** True when a new alert row was inserted. */
  alerted: boolean;
  /** Number of open alerts auto-resolved (node back in line with baseline). */
  resolved: number;
}

/**
 * Persist one agent drift report: upsert the per-node latest status, append
 * a history row when the drift signature changed, fire a deduped alert while
 * drifted, and auto-resolve open drift alerts once the node matches its
 * baseline again.
 */
export async function recordConfigDrift(
  queryFn: QueryFn,
  nodeId: string,
  nodeName: string,
  payload: ConfigDriftPayload
): Promise<RecordDriftResult> {
  const items = payload.items as DriftItem[];
  const signature = driftSignature(items);

  const prev = await queryFn(
    `SELECT items FROM skynet.node_config_drift WHERE node_id = $1`,
    [nodeId]
  );
  const prevItems = prev.rows.length > 0 ? ((prev.rows[0] as any)?.items ?? []) : null;
  const prevSignature = prevItems !== null ? driftSignature(prevItems as DriftItem[]) : null;
  const changed = prevSignature !== signature;

  await queryFn(
    `INSERT INTO skynet.node_config_drift
       (node_id, baseline_version, role, ok, items, checked_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6::timestamptz, NOW())
     ON CONFLICT (node_id) DO UPDATE SET
       baseline_version = EXCLUDED.baseline_version,
       role             = EXCLUDED.role,
       ok               = EXCLUDED.ok,
       items            = EXCLUDED.items,
       checked_at       = EXCLUDED.checked_at,
       updated_at       = NOW()`,
    [
      nodeId,
      payload.baseline_version,
      payload.role ?? null,
      payload.ok,
      JSON.stringify(items),
      payload.checked_at,
    ]
  );

  if (changed) {
    await queryFn(
      `INSERT INTO skynet.node_config_drift_history
         (node_id, baseline_version, ok, items, checked_at)
       VALUES ($1, $2, $3, $4, $5::timestamptz)`,
      [nodeId, payload.baseline_version, payload.ok, JSON.stringify(items), payload.checked_at]
    );
  }

  let alerted = false;
  let resolved = 0;
  if (!payload.ok && items.length > 0) {
    alerted = await fireDriftAlert(queryFn, nodeId, nodeName, payload, items, signature);
  } else {
    resolved = await resolveDriftAlerts(queryFn, nodeId);
  }

  return { changed, alerted, resolved };
}

/**
 * Fire one deduped drift alert. The drift signature is part of the
 * fingerprint, so repeated reports of the same drift do not duplicate, while
 * a *different* drift (or a re-drift after returning to baseline) alerts
 * again. Returns true when a new alert row was inserted.
 */
async function fireDriftAlert(
  queryFn: QueryFn,
  nodeId: string,
  nodeName: string,
  payload: ConfigDriftPayload,
  items: DriftItem[],
  signature: string
): Promise<boolean> {
  const sigHash = createHash('sha256').update(signature).digest('hex').slice(0, 16);
  const fingerprint = `${CONFIG_DRIFT_RULE_TYPE}-${nodeId}-${sigHash}`;
  const severity = maxSeverity(items);
  const diff = humanReadableDiff(items);

  const existing = await queryFn(
    `SELECT id FROM skynet.alerts WHERE fingerprint = $1 AND status = 'active' LIMIT 1`,
    [fingerprint]
  );
  if (existing.rows.length > 0) return false;

  const ins = await queryFn(
    `INSERT INTO skynet.alerts
       (node_id, node_name, rule_type, severity, title, message, status, fingerprint, triggered_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, NOW())
     ON CONFLICT DO NOTHING
     RETURNING id`,
    [
      nodeId,
      nodeName,
      CONFIG_DRIFT_RULE_TYPE,
      severity,
      `Config drift: ${nodeName}`,
      `${nodeName} diverged from its declared config baseline ` +
        `(baseline v${payload.baseline_version}${payload.role ? `, role ${payload.role}` : ''}):\n` +
        `${diff}\n` +
        `Bring the node back in line with the baseline, or update the baseline if the ` +
        `change is intentional. A chain_config_hash mismatch means the node runs different ` +
        `chain parameters than the fleet and must be fixed immediately.`,
      fingerprint,
    ]
  );
  return (ins.rows?.length ?? 0) > 0;
}

/**
 * Resolve every open config-drift alert for a node (called when the node
 * matches its baseline again). Returns the number resolved.
 */
async function resolveDriftAlerts(queryFn: QueryFn, nodeId: string): Promise<number> {
  const res = await queryFn(
    `UPDATE skynet.alerts
        SET status = 'resolved', resolved_at = NOW()
      WHERE rule_type = $1 AND node_id = $2 AND status = 'active'`,
    [CONFIG_DRIFT_RULE_TYPE, nodeId]
  );
  return res.rowCount ?? 0;
}
