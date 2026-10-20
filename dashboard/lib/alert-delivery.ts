/**
 * Alert Delivery Module for XDC SkyNet
 * Handles Telegram and Webhook alert delivery with fallback to env vars
 *
 * Webhook deliveries go through the durable queue in lib/webhook-queue.ts
 * (#727): persisted delivery log, HMAC-SHA256 signing, retry with exponential
 * backoff, and replay support. When the queue table is unavailable
 * (migration 141 not applied) delivery falls back to the direct POST below.
 */

import { query } from '@/lib/db';
import {
  enqueueWebhookDelivery,
  processDeliveryById,
  signWebhookPayload,
  WEBHOOK_SIGNATURE_HEADER,
} from '@/lib/webhook-queue';
import { publishEvent } from '@/lib/event-subscriptions';
import { logger } from '@/lib/logger';
import { getTelegramBreaker, PermanentDestinationError, RateLimitedError } from '@/lib/outbound-breakers';
import { CircuitBreakerError } from '@/lib/circuit-breaker';
import { guardedFetch } from '@/lib/guarded-fetch';
import { deliverToOnCallChannel, meetsMinSeverity, type AlertDriverPayload } from '@/lib/alert-drivers';
import { recordDelivery } from '@/lib/channel-health';
import { buildAlertDeepLink } from '@/lib/app-url';
import { resolveRunbookUrl } from '@/lib/alert-runbooks';
import { escapeKindForChannel, renderTemplate, type TemplateVars } from '@/lib/alert-template';
import {
  findTemplate,
  getAlertRuleContext,
  listDeliverableChannels,
} from '@/lib/db/queries/alert-channel-ops';

/**
 * Fan the alert lifecycle out to user-defined event subscriptions (#755).
 * Fire-and-forget: subscription delivery must never delay or break alert
 * delivery itself, and publishEvent already swallows storage errors.
 */
function publishAlertEvent(
  type: 'alert.fired' | 'alert.resolved',
  incident: Incident,
  nodeInfo: NodeInfo,
  extra?: Record<string, unknown>
): void {
  publishEvent({
    type,
    severity: incident.severity,
    nodeId: incident.node_id,
    data: {
      incident: {
        id: incident.id,
        type: incident.type,
        title: incident.title,
        status: incident.status,
        detected_at: incident.detected_at,
      },
      node: { id: nodeInfo.id, name: nodeInfo.name, role: nodeInfo.role },
      ...extra,
    },
  }).catch((err) => {
    logger.warn('[EventSubscriptions] publish failed', {
      message: err instanceof Error ? err.message : String(err),
    });
  });
}

export interface AlertTarget {
  /** alert_channels.id — absent for env-var fallback channels. */
  id?: string;
  type: 'telegram' | 'webhook' | OnCallTargetType;
  /** alert_channels.min_severity -- alerts below it are not delivered to this channel. */
  minSeverity?: string | null;
  config: {
    // Telegram
    botToken?: string;
    chatId?: string;
    // Webhook
    url?: string;
    secret?: string;
    // email / slack / discord / pagerduty / opsgenie: raw channel config,
    // interpreted by lib/alert-drivers.ts.
    [key: string]: any;
  };
}

/** Channel types delivered through lib/alert-drivers.ts (email added in #1160). */
type OnCallTargetType = 'email' | 'slack' | 'discord' | 'pagerduty' | 'opsgenie' | 'push';
const ON_CALL_TARGET_TYPES: readonly string[] = ['email', 'slack', 'discord', 'pagerduty', 'opsgenie', 'push'];

export interface Incident {
  id: number;
  node_id: string;
  type: string;
  severity: 'critical' | 'warning' | 'info';
  title: string;
  description?: string;
  detected_at: string;
  status: string;
}

export interface NodeInfo {
  id: string;
  name?: string;
  ipv4?: string;
  role?: string;
}

/**
 * Send a Telegram alert message
 */
export async function sendTelegramAlert(
  botToken: string,
  chatId: string,
  message: string
): Promise<boolean> {
  // #810 — short-circuit after repeated Telegram failures to THIS
  // (botToken, chatId) destination instead of always burning the full 10s
  // timeout on every alert (worst exactly when a fleet incident fires many
  // alerts at once). Keyed per destination — not one global breaker — so a
  // dead channel (bot removed from the group -> permanent 403) can never
  // suppress delivery to a different, healthy channel; see
  // lib/outbound-breakers.ts. The caller (deliverAlert / deliverResolution)
  // always logs the outcome to alert_history regardless of the return value
  // here, so a tripped breaker degrades to "recorded as failed", never a
  // silently dropped alert.
  try {
    return await getTelegramBreaker(botToken, chatId).execute(async () => {
      const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: message,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        const errMessage = `Telegram API error: HTTP ${res.status}`;
        // 429 = backpressure, not an outage; a non-429 4xx (e.g. 403 "bot
        // was kicked from the group") is a permanent per-destination
        // problem. Neither should count toward this breaker tripping —
        // only network errors, timeouts and 5xx do.
        if (res.status === 429) throw new RateLimitedError(errMessage);
        if (res.status >= 400 && res.status < 500) {
          throw new PermanentDestinationError(errMessage, res.status);
        }
        throw new Error(errMessage);
      }
      return true;
    });
  } catch (err) {
    if (err instanceof CircuitBreakerError) {
      logger.error(`Telegram circuit breaker OPEN — send skipped (retry in ${err.retryAfterMs}ms)`);
    } else {
      logger.error('Telegram send failed', err instanceof Error ? err : new Error(String(err)));
    }
    return false;
  }
}

/**
 * Send a webhook alert (direct, best-effort).
 *
 * The durable path (#727) is enqueueWebhookDelivery + processDeliveryById;
 * this remains as the pre-migration fallback and for callers that genuinely
 * need a one-shot send. When a secret is configured the payload is signed
 * with HMAC-SHA256 (X-SkyNet-Signature, "sha256=<hex>"); the legacy
 * X-Webhook-Secret header is kept for receivers that still expect it.
 *
 * #965: url is operator-supplied (alert_channels.config.url), screened once
 * at write time only — unlike the durable path (lib/webhook-queue.ts's
 * attemptDelivery), this direct-send fallback previously had no redirect
 * policy at all (a plain `fetch` that follows redirects transparently), so
 * a registered webhook could 302 straight to an internal host with zero
 * DNS-rebinding required. guardedFetch() closes both gaps: resolve-time
 * re-screening plus a hard no-redirect policy.
 */
export async function sendWebhookAlert(
  url: string,
  payload: unknown,
  secret?: string
): Promise<boolean> {
  try {
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'User-Agent': 'XDC-SkyNet-Alert/1.0',
    };
    if (secret) {
      headers['X-Webhook-Secret'] = secret;
      headers[WEBHOOK_SIGNATURE_HEADER] = signWebhookPayload(body, secret);
    }

    const res = await guardedFetch(url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(10000),
      context: 'webhook alert (direct fallback)',
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Deliver a webhook payload through the durable queue (#727): persist the
 * delivery row, run the first attempt inline, and leave retries to the
 * WebhookDeliveryQueue background job. Falls back to a direct send when the
 * queue table is unavailable.
 */
export async function sendWebhookAlertDurable(
  url: string,
  payload: unknown,
  secret?: string,
  channelId?: string
): Promise<boolean> {
  const deliveryId = await enqueueWebhookDelivery({ channelId, url, payload, secret });
  if (!deliveryId) {
    return sendWebhookAlert(url, payload, secret);
  }
  return (await processDeliveryById(deliveryId)) === 'delivered';
}

/**
 * Escape node-reported strings before embedding in Telegram HTML —
 * node names/descriptions are operator-controlled and must be treated
 * as hostile (#498 hardening).
 */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

interface AlertLinks {
  dashboardUrl?: string;
  runbookUrl?: string;
}

/**
 * Format incident as HTML message for Telegram
 */
function formatTelegramMessage(
  incident: Incident,
  node: NodeInfo,
  metrics?: {
    blockHeight?: number;
    peerCount?: number;
    cpuPercent?: number;
    diskPercent?: number;
    fleetMaxHeight?: number;
  },
  links?: AlertLinks
): string {
  const severityEmoji = {
    critical: '🔴',
    warning: '🟡',
    info: '🔵',
  };

  const typeLabels: Record<string, string> = {
    sync_stall: 'Sync Stall',
    peer_drop: 'Peer Drop',
    disk_pressure: 'Disk Pressure',
    block_drift: 'Block Drift',
    node_down: 'Node Down',
    heartbeat_gap: 'Heartbeat Gap',
  };

  let message = `${severityEmoji[incident.severity]} <b>${incident.severity.toUpperCase()}: ${escapeHtml(typeLabels[incident.type] || incident.type)}</b>\n\n`;
  message += `<b>Node:</b> ${escapeHtml(node.name || node.id)}\n`;
  
  if (metrics?.blockHeight !== undefined) {
    const stuckDuration = incident.type === 'sync_stall' ? ' (stuck 5m+)' : '';
    message += `<b>Block:</b> ${metrics.blockHeight.toLocaleString()}${stuckDuration}\n`;
  }
  
  if (metrics?.fleetMaxHeight !== undefined && metrics?.blockHeight !== undefined) {
    const drift = metrics.fleetMaxHeight - metrics.blockHeight;
    if (drift > 0) {
      message += `<b>Fleet Max:</b> ${metrics.fleetMaxHeight.toLocaleString()} (${drift} behind)\n`;
    }
  }
  
  if (metrics?.peerCount !== undefined) {
    message += `<b>Peers:</b> ${metrics.peerCount}`;
    if (metrics.cpuPercent !== undefined) {
      message += ` | <b>CPU:</b> ${metrics.cpuPercent}%`;
    }
    message += '\n';
  }
  
  if (metrics?.diskPercent !== undefined) {
    message += `<b>Disk:</b> ${metrics.diskPercent}% used\n`;
  }

  if (incident.description) {
    message += `\n${escapeHtml(incident.description)}\n`;
  }

  // #1172: dashboard link only when a public base URL is configured (no
  // hard-coded fallback host); runbook link whenever one resolves.
  if (links?.dashboardUrl) {
    message += `\n<a href="${escapeHtml(links.dashboardUrl)}">View Dashboard</a>`;
  }
  if (links?.runbookUrl) {
    message += `\n<a href="${escapeHtml(links.runbookUrl)}">Runbook</a>`;
  }

  return message;
}

/**
 * Load alert channels from database or fallback to environment variables.
 * Paused channels (#1165) are excluded by the query.
 */
async function loadAlertChannels(): Promise<AlertTarget[]> {
  const channels: AlertTarget[] = [];

  try {
    // Try to load from database first
    const rows = await listDeliverableChannels();

    for (const row of rows) {
      const config = row.config || {};

      if (row.channel_type === 'telegram') {
        channels.push({
          id: row.id,
          type: 'telegram',
          minSeverity: row.min_severity,
          config: {
            botToken: config.botToken || config.bot_token,
            chatId: config.chatId || config.chat_id,
          },
        });
      } else if (row.channel_type === 'webhook') {
        channels.push({
          id: row.id,
          type: 'webhook',
          minSeverity: row.min_severity,
          config: {
            url: config.url,
            secret: config.secret,
          },
        });
      } else if (ON_CALL_TARGET_TYPES.includes(row.channel_type)) {
        // #1160: email (and the #497 on-call types) were stored but never
        // delivered on the firing path.
        channels.push({
          id: row.id,
          type: row.channel_type as OnCallTargetType,
          minSeverity: row.min_severity,
          config,
        });
      } else {
        logger.error(
          `[AlertDelivery] channel ${row.id} has type "${row.channel_type}" with no delivery path - skipped`
        );
      }
    }
  } catch {
    // Table might not exist or other error, fallback to env vars
  }

  // Fallback to environment variables if no channels loaded
  if (channels.length === 0) {
    const telegramToken = process.env.TELEGRAM_BOT_TOKEN;
    const telegramChatId = process.env.TELEGRAM_CHAT_ID;

    if (telegramToken && telegramChatId) {
      channels.push({
        type: 'telegram',
        config: {
          botToken: telegramToken,
          chatId: telegramChatId,
        },
      });
    }

    const webhookUrl = process.env.WEBHOOK_URL;
    if (webhookUrl) {
      channels.push({
        type: 'webhook',
        config: {
          url: webhookUrl,
          secret: process.env.WEBHOOK_SECRET,
        },
      });
    }
  }

  return channels;
}

/**
 * Get node information by ID
 */
async function getNodeInfo(nodeId: string): Promise<NodeInfo | null> {
  try {
    const result = await query(
      `SELECT id, name, ipv4, role FROM skynet.nodes WHERE id = $1`,
      [nodeId]
    );
    
    if (result.rows.length === 0) {
      return { id: nodeId };
    }
    
    return result.rows[0];
  } catch {
    return { id: nodeId };
  }
}

/**
 * Log alert to alert_history table
 */
async function logAlertHistory(
  incidentId: number,
  nodeId: string,
  channelType: string,
  success: boolean,
  message?: string
): Promise<void> {
  try {
    // The table schema uses channels_notified as text[] and message as text
    await query(
      `INSERT INTO skynet.alert_history 
       (incident_id, node_id, channels_notified, message, sent_at)
       VALUES ($1, $2, $3, $4, NOW())`,
      [incidentId, nodeId, [channelType], message || null]
    );
  } catch (err) {
    console.error('Failed to log alert history:', err);
  }
}

interface RenderContext {
  ruleId: number | null;
  links: AlertLinks;
  vars: TemplateVars;
}

/**
 * Per-alert context shared by every channel: dashboard/runbook links (#1172)
 * and the template variables (#1166). The rule lookup is guarded on alert
 * type and node so callers whose incident.id is not an alerts.id (detectors)
 * never pick up another alert's rule.
 */
async function buildRenderContext(incident: Incident, nodeInfo: NodeInfo): Promise<RenderContext> {
  let rule = null;
  try {
    rule = await getAlertRuleContext(incident.id, incident.type, incident.node_id);
  } catch (err) {
    logger.warn('[AlertDelivery] rule context lookup failed', {
      message: err instanceof Error ? err.message : String(err),
    });
  }
  const dashboardUrl = buildAlertDeepLink(nodeInfo.id) ?? undefined;
  const runbookUrl = resolveRunbookUrl(rule?.runbook_url, rule?.condition_type ?? incident.type);
  return {
    ruleId: rule?.rule_id ?? null,
    links: { dashboardUrl, runbookUrl },
    vars: {
      node: nodeInfo.name || nodeInfo.id,
      severity: incident.severity,
      // The engine hands over its human message as the description; that is the
      // closest thing to "the observed value" available on this path.
      value: incident.description ?? '',
      threshold: rule?.threshold_value ?? '',
      runbook_url: runbookUrl,
      dashboard_url: dashboardUrl,
    },
  };
}

/**
 * Operator template text for this channel (#1166): rule override, then
 * channel template. Returns undefined for "use the built-in text", including
 * when rendering fails (logged, never fatal).
 */
async function templateText(
  channel: AlertTarget,
  ctx: RenderContext,
  resolved: boolean
): Promise<string | undefined> {
  if (!channel.id) return undefined;
  try {
    const t = await findTemplate(channel.id, ctx.ruleId);
    if (!t) return undefined;
    return renderTemplate(
      resolved ? t.resolved_body : t.firing_body,
      ctx.vars,
      escapeKindForChannel(channel.type)
    );
  } catch (err) {
    logger.error(
      '[AlertDelivery] template render failed - using built-in text',
      err instanceof Error ? err : new Error(String(err))
    );
    return undefined;
  }
}

const TELEGRAM_TYPE_LABELS: Record<string, string> = {
  sync_stall: 'Sync Stall',
  peer_drop: 'Peer Drop',
  disk_pressure: 'Disk Pressure',
  block_drift: 'Block Drift',
  node_down: 'Node Down',
  heartbeat_gap: 'Heartbeat Gap',
};

function formatTelegramResolution(
  incident: Incident,
  nodeInfo: NodeInfo,
  resolutionDetails: string | undefined,
  links: AlertLinks
): string {
  let message = `✅ <b>RESOLVED: ${escapeHtml(TELEGRAM_TYPE_LABELS[incident.type] || incident.type)}</b>\n\n`;
  message += `<b>Node:</b> ${escapeHtml(nodeInfo.name || nodeInfo.id)}\n`;
  message += `<b>Severity:</b> ${incident.severity}\n`;
  if (resolutionDetails) {
    message += `\n${escapeHtml(resolutionDetails)}\n`;
  }
  message += `\n<em>Incident auto-resolved at ${new Date().toLocaleString()}</em>`;
  if (links.dashboardUrl) message += `\n<a href="${escapeHtml(links.dashboardUrl)}">View Dashboard</a>`;
  return message;
}

/**
 * Deliver one alert (firing or resolved) to one channel. Returns whether it
 * was delivered. Persisted channel health (#1165) is updated here for every
 * type except webhook, whose durable queue records the FINAL outcome itself.
 */
async function deliverToChannel(
  channel: AlertTarget,
  incident: Incident,
  nodeInfo: NodeInfo,
  ctx: RenderContext,
  mode: { resolved: boolean; metrics?: Parameters<typeof formatTelegramMessage>[2]; resolutionDetails?: string }
): Promise<boolean> {
  const { resolved } = mode;
  const custom = await templateText(channel, ctx, resolved);
  let delivered = false;
  let configured = true;

  if (channel.type === 'telegram') {
    const token = channel.config.botToken || process.env.TELEGRAM_BOT_TOKEN;
    const chatId = channel.config.chatId || process.env.TELEGRAM_CHAT_ID;
    if (token && chatId) {
      const message =
        custom ??
        (resolved
          ? formatTelegramResolution(incident, nodeInfo, mode.resolutionDetails, ctx.links)
          : formatTelegramMessage(incident, nodeInfo, mode.metrics, ctx.links));
      delivered = await sendTelegramAlert(token, chatId, message);
    } else {
      configured = false;
    }
  } else if (channel.type === 'webhook') {
    const url = channel.config.url || process.env.WEBHOOK_URL;
    if (!url) return false;
    const links = {
      url: ctx.links.dashboardUrl,
      runbook_url: ctx.links.runbookUrl,
    };
    const payload = resolved
      ? {
          event: 'incident_resolved',
          incident: {
            id: incident.id,
            type: incident.type,
            severity: incident.severity,
            title: incident.title,
            status: 'resolved',
            resolved_at: new Date().toISOString(),
          },
          node: nodeInfo,
          resolution_details: mode.resolutionDetails,
          ...(custom !== undefined ? { message: custom } : {}),
          ...links,
          timestamp: new Date().toISOString(),
        }
      : {
          incident: {
            id: incident.id,
            type: incident.type,
            severity: incident.severity,
            title: incident.title,
            description: incident.description,
            status: incident.status,
            detected_at: incident.detected_at,
          },
          node: nodeInfo,
          metrics: mode.metrics,
          ...(custom !== undefined ? { message: custom } : {}),
          ...links,
          timestamp: new Date().toISOString(),
        };
    // Durable queue records the final outcome in channel health.
    return sendWebhookAlertDurable(url, payload, channel.config.secret, channel.id);
  } else {
    // email / slack / discord / pagerduty / opsgenie via lib/alert-drivers.ts
    const payload: AlertDriverPayload = {
      severity: incident.severity,
      title: incident.title,
      message: (resolved ? mode.resolutionDetails : incident.description) || '',
      nodeName: nodeInfo.name || nodeInfo.id,
      nodeId: nodeInfo.id,
      fingerprint: `skynet-incident-${incident.id}`,
      status: resolved ? 'resolved' : 'active',
      url: ctx.links.dashboardUrl,
      runbookUrl: ctx.links.runbookUrl,
      renderedText: custom,
    };
    delivered = await deliverToOnCallChannel(channel.type, channel.config, payload);
  }

  await recordDelivery(
    'alert_channels',
    channel.id,
    delivered,
    configured ? 'delivery failed' : 'channel config incomplete'
  );
  return delivered;
}

/**
 * Deliver alert to all configured channels
 * Main entry point for alert delivery
 */
export async function deliverAlert(
  incident: Incident,
  node?: NodeInfo | string,
  metrics?: {
    blockHeight?: number;
    peerCount?: number;
    cpuPercent?: number;
    diskPercent?: number;
    fleetMaxHeight?: number;
  }
): Promise<{ success: boolean; channelsAttempted: number; channelsSucceeded: number }> {
  let nodeInfo: NodeInfo;

  if (typeof node === 'string') {
    const info = await getNodeInfo(node);
    nodeInfo = info || { id: node };
  } else {
    nodeInfo = node || { id: incident.node_id };
  }

  // #755 — notify user-defined event subscribers (fire-and-forget).
  publishAlertEvent('alert.fired', incident, nodeInfo);

  const channels = await loadAlertChannels();
  let succeeded = 0;

  if (channels.length === 0) {
    console.warn('No alert channels configured');
    return { success: false, channelsAttempted: 0, channelsSucceeded: 0 };
  }

  const ctx = await buildRenderContext(incident, nodeInfo);
  let attempted = 0;

  for (const channel of channels) {
    if (!meetsMinSeverity(incident.severity, channel.minSeverity)) continue;
    attempted++;
    let delivered = false;

    try {
      delivered = await deliverToChannel(channel, incident, nodeInfo, ctx, { resolved: false, metrics });
      if (delivered) {
        succeeded++;
      }
    } catch (err) {
      console.error(`Failed to deliver alert via ${channel.type}:`, err);
    }

    // Log to alert history
    await logAlertHistory(
      incident.id,
      incident.node_id,
      channel.type,
      delivered,
      delivered ? undefined : 'Delivery failed'
    );
  }

  return {
    success: succeeded > 0,
    channelsAttempted: attempted,
    channelsSucceeded: succeeded,
  };
}

/**
 * Deliver resolution notification
 */
export async function deliverResolution(
  incident: Incident,
  node?: NodeInfo | string,
  resolutionDetails?: string
): Promise<{ success: boolean; channelsAttempted: number; channelsSucceeded: number }> {
  let nodeInfo: NodeInfo;

  if (typeof node === 'string') {
    const info = await getNodeInfo(node);
    nodeInfo = info || { id: node };
  } else {
    nodeInfo = node || { id: incident.node_id };
  }

  // #755 — notify user-defined event subscribers (fire-and-forget).
  publishAlertEvent('alert.resolved', incident, nodeInfo, {
    resolution_details: resolutionDetails,
  });

  const channels = await loadAlertChannels();
  let succeeded = 0;
  let attempted = 0;
  const ctx = channels.length > 0 ? await buildRenderContext(incident, nodeInfo) : null;

  for (const channel of channels) {
    if (!ctx || !meetsMinSeverity(incident.severity, channel.minSeverity)) continue;
    attempted++;
    try {
      if (await deliverToChannel(channel, incident, nodeInfo, ctx, { resolved: true, resolutionDetails })) {
        succeeded++;
      }
    } catch (err) {
      console.error(`Failed to deliver resolution via ${channel.type}:`, err);
    }
  }

  return {
    success: succeeded > 0,
    channelsAttempted: attempted,
    channelsSucceeded: succeeded,
  };
}
