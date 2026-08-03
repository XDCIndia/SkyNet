/**
 * On-call / chat alert channel drivers for XDC SkyNet
 * Issue #497: Slack, Discord, PagerDuty (Events API v2), OpsGenie (v2 alerts API)
 *
 * Design rules:
 * - Every fetch uses AbortSignal.timeout (audit finding #460).
 * - Drivers never throw — they return a boolean so one broken channel cannot
 *   block delivery to the others.
 * - Node-reported strings (names, messages) are hostile: escaped for Slack
 *   mrkdwn and mention-neutralized for Discord.
 *
 * #965: sendSlackAlert/sendDiscordAlert take webhookUrl from
 * skynet.alert_channels.config — operator-supplied and, unlike the generic
 * 'webhook' channel type, NOT screened by webhookUrlValidationError() at
 * save time (app/api/v1/alerts/channels/route.ts's assertWebhookConfigSafe
 * only checks channelType === 'webhook'; slack/discord configs only get
 * zod's z.string().url() shape check). These two are converted to
 * guardedFetch() so the SSRF guard applies regardless of that write-time
 * gap. sendPagerDutyAlert/sendOpsGenieAlert stay on plain fetch — their
 * hosts are hardcoded API endpoints, not operator-supplied.
 */

import { guardedFetch } from '@/lib/guarded-fetch';

export type AlertSeverity = 'critical' | 'warning' | 'info';

export interface AlertDriverPayload {
  severity: AlertSeverity;
  title: string;
  message: string;
  nodeName?: string;
  nodeId?: string;
  /** Used as the PagerDuty dedup_key / OpsGenie alias. */
  fingerprint?: string;
  /** 'active' | 'acknowledged' | 'resolved' — resolved sends a PD resolve event. */
  status?: string;
}

const FETCH_TIMEOUT_MS = 10_000;

const SEVERITY_RANK: Record<AlertSeverity, number> = {
  info: 0,
  warning: 1,
  critical: 2,
};

/**
 * Severity gate: should a channel configured with `minSeverity` receive an
 * alert of `alertSeverity`?
 */
export function meetsMinSeverity(
  alertSeverity: AlertSeverity,
  minSeverity?: string | null
): boolean {
  const min = (minSeverity as AlertSeverity) || 'info';
  const minRank = SEVERITY_RANK[min] ?? 0;
  return SEVERITY_RANK[alertSeverity] >= minRank;
}

/** Escape Slack mrkdwn control characters in untrusted text. */
function escapeSlack(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** Neutralize @everyone / @here mass-mentions in untrusted text for Discord. */
function sanitizeDiscord(text: string): string {
  return text.replace(/@(everyone|here)/gi, '@\u200b$1');
}

const SEVERITY_EMOJI: Record<AlertSeverity, string> = {
  critical: ':rotating_light:',
  warning: ':warning:',
  info: ':information_source:',
};

const SEVERITY_COLOR: Record<AlertSeverity, number> = {
  critical: 0xef4444,
  warning: 0xf59e0b,
  info: 0x1e90ff,
};

/**
 * Slack incoming webhook with a Block Kit section.
 * Config: { webhookUrl }
 */
export async function sendSlackAlert(
  webhookUrl: string,
  payload: AlertDriverPayload
): Promise<boolean> {
  try {
    const lines = [`*${payload.severity.toUpperCase()}*: ${escapeSlack(payload.title)}`];
    if (payload.nodeName) lines.push(`*Node:* ${escapeSlack(payload.nodeName)}`);
    if (payload.message) lines.push(escapeSlack(payload.message));
    const text = `${SEVERITY_EMOJI[payload.severity]} ${lines.join('\n')}`;

    const res = await guardedFetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }],
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      context: 'slack alert channel',
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Discord webhook with a rich embed.
 * Config: { webhookUrl, username? }
 */
export async function sendDiscordAlert(
  webhookUrl: string,
  payload: AlertDriverPayload,
  username = 'SkyNet'
): Promise<boolean> {
  try {
    const fields = payload.nodeName
      ? [{ name: 'Node', value: sanitizeDiscord(payload.nodeName).slice(0, 1024), inline: true }]
      : [];

    const res = await guardedFetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username,
        embeds: [
          {
            title: sanitizeDiscord(payload.title).slice(0, 256),
            description: sanitizeDiscord(payload.message || '').slice(0, 4096),
            color: SEVERITY_COLOR[payload.severity],
            fields,
            footer: { text: `XDC SkyNet · ${payload.severity.toUpperCase()}` },
            timestamp: new Date().toISOString(),
          },
        ],
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      context: 'discord alert channel',
    });
    // Discord returns 200 or 204 for webhook posts
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * PagerDuty Events API v2.
 * Config: { routingKey }
 * dedup_key = alert fingerprint (falls back to title:nodeId) so repeat
 * escalations of the same alert attach to one PD incident instead of
 * opening a new one each time. Resolved alerts send event_action=resolve.
 */
export async function sendPagerDutyAlert(
  routingKey: string,
  payload: AlertDriverPayload
): Promise<boolean> {
  try {
    const dedupKey =
      payload.fingerprint ||
      `${payload.title}:${payload.nodeId || payload.nodeName || 'fleet'}`;

    const body: Record<string, unknown> = {
      routing_key: routingKey,
      dedup_key: dedupKey,
      event_action: payload.status === 'resolved' ? 'resolve' : 'trigger',
    };

    if (payload.status !== 'resolved') {
      body.payload = {
        summary: payload.nodeName
          ? `${payload.title} (${payload.nodeName})`
          : payload.title,
        severity: payload.severity, // critical | warning | info — all valid PD severities
        source: 'skynet',
        custom_details: {
          message: payload.message,
          node_id: payload.nodeId,
          node_name: payload.nodeName,
        },
      };
    }

    const res = await fetch('https://events.pagerduty.com/v2/enqueue', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * OpsGenie v2 alerts API.
 * Config: { apiKey, region? } — region 'eu' uses api.eu.opsgenie.com.
 * alias = alert fingerprint so repeats update one alert (OpsGenie dedup).
 */
export async function sendOpsGenieAlert(
  apiKey: string,
  payload: AlertDriverPayload,
  region: 'us' | 'eu' = 'us'
): Promise<boolean> {
  try {
    const priority = { critical: 'P1', warning: 'P3', info: 'P5' }[payload.severity];
    const host = region === 'eu' ? 'api.eu.opsgenie.com' : 'api.opsgenie.com';

    const res = await fetch(`https://${host}/v2/alerts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `GenieKey ${apiKey}`,
      },
      body: JSON.stringify({
        message: payload.title.slice(0, 130), // OpsGenie message limit
        alias: payload.fingerprint || undefined,
        description: payload.message || undefined,
        entity: payload.nodeName || undefined,
        priority,
        source: 'skynet',
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Dispatch a payload to one of the four on-call channel types.
 * Accepts the config shapes stored in skynet.alert_channels.config, tolerating
 * both camelCase and snake_case keys. Returns false for unknown types or
 * missing config — callers decide whether that counts as a delivery failure.
 */
export async function deliverToOnCallChannel(
  channelType: string,
  config: Record<string, any>,
  payload: AlertDriverPayload
): Promise<boolean> {
  switch (channelType) {
    case 'slack': {
      const url = config.webhookUrl || config.webhook_url || config.url;
      if (!url) return false;
      return sendSlackAlert(url, payload);
    }
    case 'discord': {
      const url = config.webhookUrl || config.webhook_url || config.url;
      if (!url) return false;
      return sendDiscordAlert(url, payload, config.username);
    }
    case 'pagerduty': {
      const key = config.routingKey || config.routing_key || config.serviceKey || config.service_key;
      if (!key) return false;
      return sendPagerDutyAlert(key, payload);
    }
    case 'opsgenie': {
      const key = config.apiKey || config.api_key;
      if (!key) return false;
      return sendOpsGenieAlert(key, payload, config.region);
    }
    default:
      return false;
  }
}
