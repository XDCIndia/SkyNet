/**
 * SQL for alert-channel delivery health (#1165), message templates (#1166)
 * and rule/runbook context (#1172). Kept out of the delivery modules so they
 * stay free of inline SQL.
 *
 * Every reader tolerates the new columns/tables being absent (migrations
 * 245-247 not yet applied) by falling back to the pre-migration shape, so a
 * deploy that lands before its migration degrades to old behaviour instead of
 * dropping every alert channel.
 */

import { query } from '@/lib/db';

export type HealthTable = 'alert_channels' | 'event_subscriptions';

export interface ActiveChannelRow {
  id: string;
  channel_type: string;
  config: Record<string, any> | null;
  min_severity: string | null;
}

/** Active, un-paused channels. Falls back to the legacy column list. */
export async function listDeliverableChannels(): Promise<ActiveChannelRow[]> {
  try {
    const res = await query(
      `SELECT id, channel_type, config, min_severity
         FROM skynet.alert_channels
        WHERE is_active = true AND paused_at IS NULL`
    );
    return res.rows;
  } catch (err) {
    if (!/paused_at|min_severity/.test(String((err as Error)?.message))) throw err;
    const res = await query(
      `SELECT id, channel_type, config FROM skynet.alert_channels WHERE is_active = true`
    );
    return res.rows.map((r: any) => ({ ...r, min_severity: null }));
  }
}

/** Active, un-paused channels other than `excludeId` -- recipients of a "channel paused" notice. */
export async function listNoticeChannels(excludeId: string | null): Promise<ActiveChannelRow[]> {
  const res = await query(
    `SELECT id, channel_type, config, min_severity
       FROM skynet.alert_channels
      WHERE is_active = true AND paused_at IS NULL AND ($1::uuid IS NULL OR id <> $1::uuid)`,
    [excludeId]
  );
  return res.rows;
}

export interface HealthOutcome {
  consecutiveFailures: number;
  /** True only on the call that moved the row from active to paused. */
  newlyPaused: boolean;
  name: string;
}

/** Reset the failure counter after a successful delivery. No-op when already clean. */
export async function resetDeliveryHealth(table: HealthTable, id: string): Promise<void> {
  await query(
    `UPDATE skynet.${table}
        SET consecutive_failures = 0, last_error = NULL
      WHERE id = $1 AND (consecutive_failures > 0 OR last_error IS NOT NULL)`,
    [id]
  );
}

/**
 * Count one final delivery failure; pause the row when the counter reaches
 * `maxFailures`. Paused rows are not touched again (WHERE paused_at IS NULL),
 * so exactly one caller observes newlyPaused = true.
 */
export async function bumpDeliveryFailure(
  table: HealthTable,
  id: string,
  error: string,
  maxFailures: number
): Promise<HealthOutcome | null> {
  const res = await query(
    `UPDATE skynet.${table}
        SET consecutive_failures = consecutive_failures + 1,
            last_error = $2,
            last_failure_at = NOW(),
            paused_at = CASE WHEN consecutive_failures + 1 >= $3 THEN NOW() ELSE NULL END
      WHERE id = $1 AND paused_at IS NULL
      RETURNING consecutive_failures, paused_at, name`,
    [id, error.slice(0, 500), maxFailures]
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    consecutiveFailures: Number(row.consecutive_failures),
    newlyPaused: row.paused_at != null,
    name: row.name,
  };
}

/** Manual resume: clear counter, error and pause marker. Returns false when the channel does not exist. */
export async function resumeChannel(id: string): Promise<boolean> {
  const res = await query(
    `UPDATE skynet.alert_channels
        SET consecutive_failures = 0, last_error = NULL, last_failure_at = NULL,
            paused_at = NULL, updated_at = NOW()
      WHERE id = $1
      RETURNING id`,
    [id]
  );
  return res.rows.length > 0;
}

// ---------------------------------------------------------------------------
// Templates (#1166)
// ---------------------------------------------------------------------------

export interface TemplateRow {
  channel_id: string;
  rule_id: number | null;
  firing_body: string;
  resolved_body: string;
}

/** Rule override first, then the channel template; null when neither exists (or the table is missing). */
export async function findTemplate(
  channelId: string,
  ruleId: number | null
): Promise<TemplateRow | null> {
  try {
    const res = await query(
      `SELECT channel_id, rule_id, firing_body, resolved_body
         FROM skynet.alert_templates
        WHERE channel_id = $1 AND (rule_id IS NULL OR rule_id = $2)
        ORDER BY rule_id NULLS LAST
        LIMIT 1`,
      [channelId, ruleId]
    );
    return res.rows[0] ?? null;
  } catch (err) {
    if (/alert_templates/.test(String((err as Error)?.message))) return null;
    throw err;
  }
}

export async function upsertChannelTemplate(
  channelId: string,
  firingBody: string,
  resolvedBody: string
): Promise<void> {
  await query(
    `INSERT INTO skynet.alert_templates (channel_id, rule_id, firing_body, resolved_body)
     VALUES ($1, NULL, $2, $3)
     ON CONFLICT (channel_id) WHERE rule_id IS NULL
     DO UPDATE SET firing_body = EXCLUDED.firing_body,
                   resolved_body = EXCLUDED.resolved_body,
                   updated_at = NOW()`,
    [channelId, firingBody, resolvedBody]
  );
}

export async function upsertRuleTemplate(
  channelId: string,
  ruleId: number,
  firingBody: string,
  resolvedBody: string
): Promise<void> {
  await query(
    `INSERT INTO skynet.alert_templates (channel_id, rule_id, firing_body, resolved_body)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (channel_id, rule_id) WHERE rule_id IS NOT NULL
     DO UPDATE SET firing_body = EXCLUDED.firing_body,
                   resolved_body = EXCLUDED.resolved_body,
                   updated_at = NOW()`,
    [channelId, ruleId, firingBody, resolvedBody]
  );
}

/** Delete the channel template (ruleId null) or one rule override. Returns whether a row existed. */
export async function deleteTemplate(channelId: string, ruleId: number | null): Promise<boolean> {
  const res = await query(
    `DELETE FROM skynet.alert_templates
      WHERE channel_id = $1 AND rule_id IS NOT DISTINCT FROM $2
      RETURNING id`,
    [channelId, ruleId]
  );
  return res.rows.length > 0;
}

export async function channelExists(channelId: string): Promise<{ id: string; channel_type: string } | null> {
  const res = await query(
    `SELECT id, channel_type FROM skynet.alert_channels WHERE id = $1`,
    [channelId]
  );
  return res.rows[0] ?? null;
}

// ---------------------------------------------------------------------------
// Alert -> rule context (#1166 rule override, #1172 runbook)
// ---------------------------------------------------------------------------

export interface AlertRuleContext {
  rule_id: number | null;
  runbook_url: string | null;
  threshold_value: string | number | null;
  condition_type: string | null;
}

/**
 * Rule behind an alert. incident.id is only an alerts.id on the engine path
 * (other detectors reuse the field), so the row must also match the incident's
 * rule type and node -- otherwise another alert's rule would leak in.
 */
export async function getAlertRuleContext(
  alertId: number,
  ruleType: string,
  nodeId: string
): Promise<AlertRuleContext | null> {
  const sql = (runbook: string) =>
    `SELECT a.rule_id, ${runbook} AS runbook_url, r.threshold_value, r.condition_type
       FROM skynet.alerts a
       LEFT JOIN skynet.alert_rules r ON r.id = a.rule_id
      WHERE a.id = $1
        AND a.rule_type = $2
        AND ($3 = '' OR a.node_id::text = $3)`;
  const params = [alertId, ruleType, nodeId ?? ''];
  try {
    const res = await query(sql('r.runbook_url'), params);
    return res.rows[0] ?? null;
  } catch (err) {
    if (!/runbook_url/.test(String((err as Error)?.message))) throw err;
    const res = await query(sql('NULL'), params);
    return res.rows[0] ?? null;
  }
}
