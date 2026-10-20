/**
 * Alert escalation engine for XDC SkyNet
 * Issue #497: severity → channel routing + repeat-if-unacknowledged escalation.
 *
 * Table-driven via skynet.alert_escalations (migration 102): each severity row
 * declares which channel types it routes to, how long an alert may stay
 * unacknowledged before re-notification (ALERTS.md: 5 min for criticals), the
 * repeat interval, and a hard cap on escalation attempts.
 *
 * The sweep runs alongside services/background-jobs.ts. All delivery fetches
 * time out via AbortSignal.timeout (audit #460) and driver failures never
 * throw out of the sweep.
 */

import { query } from '@/lib/db';
import { logger } from '@/lib/logger';
import { sendTelegramAlert, sendWebhookAlertDurable } from '@/lib/alert-delivery';
import { reportJobRun } from '@/lib/job-monitor';
import {
  deliverToOnCallChannel,
  meetsMinSeverity,
  type AlertDriverPayload,
  type AlertSeverity,
} from '@/lib/alert-drivers';
import { deliverToOnCallSchedule } from '@/lib/oncall';

export interface EscalationPolicy {
  severity: AlertSeverity;
  /** null = unrestricted (all channel types eligible). */
  channelTypes: string[] | null;
  escalateAfterMinutes: number;
  repeatMinutes: number;
  maxEscalations: number;
}

interface EscalatableAlert {
  id: number;
  node_id: string | null;
  node_name: string | null;
  severity: AlertSeverity;
  title: string;
  message: string | null;
  fingerprint: string | null;
  escalation_count: number;
}

interface AlertChannelRow {
  id: string;
  name: string;
  channel_type: string;
  config: Record<string, any>;
  min_severity?: string;
}

export interface EscalationSweepResult {
  alertsChecked: number;
  alertsEscalated: number;
  deliveries: number;
  failures: number;
}

/** Normalize unknown caught values for logger.error's Error parameter. */
function toError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * Fallback policy used when skynet.alert_escalations doesn't exist yet
 * (migration 102 not applied): unacknowledged criticals re-notify all active
 * channels after 5 minutes, at most every 30 minutes, capped at 5 attempts —
 * the ALERTS.md default.
 */
const FALLBACK_POLICIES: EscalationPolicy[] = [
  {
    severity: 'critical',
    channelTypes: null,
    escalateAfterMinutes: 5,
    repeatMinutes: 30,
    maxEscalations: 5,
  },
];

/**
 * Load escalation policies from the database, falling back to the ALERTS.md
 * critical-only default when the table is missing.
 */
export async function loadEscalationPolicies(): Promise<EscalationPolicy[]> {
  try {
    const result = await query(
      `SELECT severity, channel_types, escalate_after_minutes, repeat_minutes, max_escalations
       FROM skynet.alert_escalations
       WHERE is_active = true`
    );
    if (result.rows.length === 0) return FALLBACK_POLICIES;
    return result.rows.map((row: any) => ({
      severity: row.severity,
      channelTypes: Array.isArray(row.channel_types) ? row.channel_types : null,
      escalateAfterMinutes: row.escalate_after_minutes,
      repeatMinutes: row.repeat_minutes,
      maxEscalations: row.max_escalations,
    }));
  } catch (err: any) {
    // Table may not exist yet (pre-migration) — use the ALERTS.md default.
    logger.warn('[Escalation] alert_escalations unavailable, using fallback policy', {
      message: err?.message ?? String(err),
    });
    return FALLBACK_POLICIES;
  }
}

/**
 * Load active channels eligible for a severity: policy channel-type routing
 * plus the per-channel min_severity gate.
 */
export async function loadChannelsForSeverity(
  severity: AlertSeverity,
  channelTypes: string[] | null
): Promise<AlertChannelRow[]> {
  let rows: AlertChannelRow[];
  try {
    const result = await query(
      `SELECT id, name, channel_type, config, min_severity
       FROM skynet.alert_channels
       WHERE is_active = true`
    );
    rows = result.rows;
  } catch (err: any) {
    // min_severity may not exist yet (pre-migration) — retry without it.
    if (err?.message?.includes('min_severity')) {
      const result = await query(
        `SELECT id, name, channel_type, config
         FROM skynet.alert_channels
         WHERE is_active = true`
      );
      rows = result.rows;
    } else {
      throw err;
    }
  }

  return rows.filter(
    (ch) =>
      meetsMinSeverity(severity, ch.min_severity) &&
      (channelTypes === null || channelTypes.includes(ch.channel_type))
  );
}

/**
 * Deliver one payload to one channel. Handles the legacy telegram/webhook
 * types, the four on-call drivers, and 'oncall_schedule' (#637) which
 * resolves the active rotation member before forwarding. Email is not wired
 * in this path.
 */
async function deliverToChannel(
  channel: AlertChannelRow,
  payload: AlertDriverPayload
): Promise<boolean> {
  const config = channel.config || {};
  switch (channel.channel_type) {
    case 'telegram': {
      const token = config.botToken || config.bot_token;
      const chatId = config.chatId || config.chat_id;
      if (!token || !chatId) return false;
      const text =
        `🔁 <b>ESCALATION #${payload.severity.toUpperCase()}</b>: <b>${payload.title}</b>\n` +
        (payload.nodeName ? `<b>Node:</b> ${payload.nodeName}\n` : '') +
        (payload.message ? `\n${payload.message}\n` : '') +
        `\nUnacknowledged — please ack in the dashboard.`;
      return sendTelegramAlert(token, chatId, text);
    }
    case 'webhook': {
      if (!config.url) return false;
      // #727 — durable path: persisted delivery row + retry on failure.
      return sendWebhookAlertDurable(
        config.url,
        { event: 'alert_escalation', alert: payload, timestamp: new Date().toISOString() },
        config.secret,
        channel.id
      );
    }
    case 'slack':
    case 'discord':
    case 'pagerduty':
    case 'opsgenie':
    case 'push':
      return deliverToOnCallChannel(channel.channel_type, config, {
        ...payload,
        title: `[ESCALATION] ${payload.title}`,
      });
    case 'oncall_schedule':
      // #637 — resolve the active rotation member at fire time and forward
      // to their contact target.
      return deliverToOnCallSchedule(config, payload, channel.id);
    default:
      return false;
  }
}

/**
 * One escalation sweep: find active, unacknowledged alerts past their
 * escalation delay whose repeat interval has elapsed, re-notify the routed
 * channels, and bump escalated_at / escalation_count.
 *
 * An alert is marked escalated even when every delivery fails — repeat_minutes
 * is the retry cadence and max_escalations the cap; without this a dead
 * endpoint would hot-loop the sweep every tick.
 */
export async function runEscalationSweep(): Promise<EscalationSweepResult> {
  const result: EscalationSweepResult = {
    alertsChecked: 0,
    alertsEscalated: 0,
    deliveries: 0,
    failures: 0,
  };

  const policies = await loadEscalationPolicies();

  for (const policy of policies) {
    if (policy.escalateAfterMinutes <= 0 || policy.maxEscalations <= 0) continue;

    let alerts: EscalatableAlert[];
    try {
      const res = await query(
        `SELECT id, node_id, node_name, severity, title, message, fingerprint, escalation_count
         FROM skynet.alerts
         WHERE status = 'active'
           AND acknowledged_at IS NULL
           AND severity = $1
           AND triggered_at <= NOW() - $2 * INTERVAL '1 minute'
           AND (escalated_at IS NULL OR escalated_at <= NOW() - $3 * INTERVAL '1 minute')
           AND escalation_count < $4
         ORDER BY triggered_at
         LIMIT 50`,
        [policy.severity, policy.escalateAfterMinutes, policy.repeatMinutes, policy.maxEscalations]
      );
      alerts = res.rows;
    } catch (err: any) {
      // escalated_at / escalation_count may not exist yet (pre-migration)
      logger.error('[Escalation] sweep query failed', toError(err));
      continue;
    }

    for (const alert of alerts) {
      result.alertsChecked++;
      const payload: AlertDriverPayload = {
        severity: alert.severity,
        title: alert.title,
        message: alert.message || '',
        nodeName: alert.node_name || undefined,
        nodeId: alert.node_id || undefined,
        fingerprint: alert.fingerprint || undefined,
        status: 'active',
      };

      let channels: AlertChannelRow[];
      try {
        channels = await loadChannelsForSeverity(alert.severity, policy.channelTypes);
      } catch (err: any) {
        logger.error('[Escalation] failed to load channels', toError(err));
        continue;
      }

      for (const channel of channels) {
        try {
          const ok = await deliverToChannel(channel, payload);
          if (ok) result.deliveries++;
          else result.failures++;
        } catch {
          result.failures++;
        }
      }

      try {
        await query(
          `UPDATE skynet.alerts
           SET escalated_at = NOW(), escalation_count = escalation_count + 1
           WHERE id = $1`,
          [alert.id]
        );
        result.alertsEscalated++;
      } catch (err: any) {
        logger.error('[Escalation] failed to mark alert escalated', toError(err), {
          alertId: alert.id,
        });
      }

      logger.warn('[Escalation] re-notified unacknowledged alert', {
        alertId: alert.id,
        severity: alert.severity,
        escalation: alert.escalation_count + 1,
        channels: channels.map((c) => c.channel_type),
      });
    }
  }

  return result;
}

// ─────────────────────────────────────────────────────────────
// Scheduler — run the sweep on an interval (background-jobs.ts)
// ─────────────────────────────────────────────────────────────

let _escalationInterval: NodeJS.Timeout | null = null;

export function startEscalationEngine(intervalMs = 60_000): void {
  if (_escalationInterval) return; // already running
  _escalationInterval = setInterval(() => {
    runEscalationSweep()
      .then(() => reportJobRun('AlertEscalationEngine', true)) // #375
      .catch((err) => {
        reportJobRun('AlertEscalationEngine', false, err); // #375
        logger.error('[Escalation] sweep error', toError(err));
      });
  }, intervalMs);
  logger.info(`[Escalation] started, interval=${intervalMs}ms`);
}

export function stopEscalationEngine(): void {
  if (_escalationInterval) {
    clearInterval(_escalationInterval);
    _escalationInterval = null;
  }
}
