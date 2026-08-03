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
  type: 'telegram' | 'webhook';
  config: {
    // Telegram
    botToken?: string;
    chatId?: string;
    // Webhook
    url?: string;
    secret?: string;
  };
}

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
  }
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

  // Add dashboard link if node id is available
  if (node.id) {
    const dashboardUrl = process.env.DASHBOARD_URL || 'https://xdc.openscan.ai';
    message += `\n<a href="${dashboardUrl}/nodes/${encodeURIComponent(node.id)}">View Dashboard</a>`;
  }

  return message;
}

/**
 * Load alert channels from database or fallback to environment variables
 */
async function loadAlertChannels(): Promise<AlertTarget[]> {
  const channels: AlertTarget[] = [];

  try {
    // Try to load from database first
    const result = await query(
      `SELECT id, channel_type, config FROM skynet.alert_channels WHERE is_active = true`
    );

    for (const row of result.rows) {
      const config = row.config || {};

      if (row.channel_type === 'telegram') {
        channels.push({
          id: row.id,
          type: 'telegram',
          config: {
            botToken: config.botToken || config.bot_token,
            chatId: config.chatId || config.chat_id,
          },
        });
      } else if (row.channel_type === 'webhook') {
        channels.push({
          id: row.id,
          type: 'webhook',
          config: {
            url: config.url,
            secret: config.secret,
          },
        });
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

  for (const channel of channels) {
    let delivered = false;

    try {
      if (channel.type === 'telegram') {
        const token = channel.config.botToken || process.env.TELEGRAM_BOT_TOKEN;
        const chatId = channel.config.chatId || process.env.TELEGRAM_CHAT_ID;
        
        if (token && chatId) {
          const message = formatTelegramMessage(incident, nodeInfo, metrics);
          delivered = await sendTelegramAlert(token, chatId, message);
        }
      } else if (channel.type === 'webhook') {
        const url = channel.config.url || process.env.WEBHOOK_URL;
        
        if (url) {
          const payload = {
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
            metrics,
            timestamp: new Date().toISOString(),
          };
          delivered = await sendWebhookAlertDurable(url, payload, channel.config.secret, channel.id);
        }
      }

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
    channelsAttempted: channels.length,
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

  for (const channel of channels) {
    let delivered = false;

    try {
      if (channel.type === 'telegram') {
        const token = channel.config.botToken || process.env.TELEGRAM_BOT_TOKEN;
        const chatId = channel.config.chatId || process.env.TELEGRAM_CHAT_ID;
        
        if (token && chatId) {
          const typeLabels: Record<string, string> = {
            sync_stall: 'Sync Stall',
            peer_drop: 'Peer Drop',
            disk_pressure: 'Disk Pressure',
            block_drift: 'Block Drift',
            node_down: 'Node Down',
            heartbeat_gap: 'Heartbeat Gap',
          };

          let message = `✅ <b>RESOLVED: ${escapeHtml(typeLabels[incident.type] || incident.type)}</b>\n\n`;
          message += `<b>Node:</b> ${escapeHtml(nodeInfo.name || nodeInfo.id)}\n`;
          message += `<b>Severity:</b> ${incident.severity}\n`;
          if (resolutionDetails) {
            message += `\n${escapeHtml(resolutionDetails)}\n`;
          }
          message += `\n<em>Incident auto-resolved at ${new Date().toLocaleString()}</em>`;

          delivered = await sendTelegramAlert(token, chatId, message);
        }
      } else if (channel.type === 'webhook') {
        const url = channel.config.url || process.env.WEBHOOK_URL;
        
        if (url) {
          const payload = {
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
            resolution_details: resolutionDetails,
            timestamp: new Date().toISOString(),
          };
          delivered = await sendWebhookAlertDurable(url, payload, channel.config.secret, channel.id);
        }
      }

      if (delivered) {
        succeeded++;
      }
    } catch (err) {
      console.error(`Failed to deliver resolution via ${channel.type}:`, err);
    }
  }

  return {
    success: succeeded > 0,
    channelsAttempted: channels.length,
    channelsSucceeded: succeeded,
  };
}
