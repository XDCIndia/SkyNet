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
import { logger } from '@/lib/logger';
import { sendEmailAlert, isSmtpConfigured } from '@/lib/notifications';
import { EmailConfigSchema } from '@/lib/alert-email-config';
import { isHttpUrl } from '@/lib/alert-runbooks';
import { listPushTokens, deletePushTokens, savePushTickets, type PushTicket } from '@/lib/db/queries/push-devices';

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
  /** Dashboard deep link (#1172); omitted when no public base URL is configured. */
  url?: string;
  /** Runbook link (#1172): rule override or per-condition default. */
  runbookUrl?: string;
  /**
   * Operator template output (#1166), already escaped for this channel type.
   * When set it replaces the built-in body text; absent = built-in text.
   */
  renderedText?: string;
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
    const text =
      payload.renderedText ?? `${SEVERITY_EMOJI[payload.severity]} ${lines.join('\n')}`;
    const buttons = [
      isHttpUrl(payload.url) && {
        type: 'button',
        text: { type: 'plain_text', text: 'View in SkyNet' },
        url: payload.url,
      },
      isHttpUrl(payload.runbookUrl) && {
        type: 'button',
        text: { type: 'plain_text', text: 'Runbook' },
        url: payload.runbookUrl,
      },
    ].filter(Boolean);

    const res = await guardedFetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        blocks: [
          { type: 'section', text: { type: 'mrkdwn', text } },
          ...(buttons.length > 0 ? [{ type: 'actions', elements: buttons }] : []),
        ],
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
    if (isHttpUrl(payload.runbookUrl)) {
      fields.push({ name: 'Runbook', value: payload.runbookUrl.slice(0, 1024), inline: false });
    }

    const res = await guardedFetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username,
        embeds: [
          {
            title: sanitizeDiscord(payload.title).slice(0, 256),
            description: (payload.renderedText ?? sanitizeDiscord(payload.message || '')).slice(0, 4096),
            ...(isHttpUrl(payload.url) ? { url: payload.url } : {}),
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
          ...(payload.renderedText ? { rendered: payload.renderedText } : {}),
        },
      };
      const links = [
        isHttpUrl(payload.url) && { href: payload.url, text: 'View in SkyNet' },
        isHttpUrl(payload.runbookUrl) && { href: payload.runbookUrl, text: 'Runbook' },
      ].filter(Boolean);
      if (links.length > 0) body.links = links;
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
        description: payload.renderedText ?? (payload.message || undefined),
        entity: payload.nodeName || undefined,
        details:
          isHttpUrl(payload.url) || isHttpUrl(payload.runbookUrl)
            ? {
                ...(isHttpUrl(payload.url) ? { url: payload.url } : {}),
                ...(isHttpUrl(payload.runbookUrl) ? { runbook_url: payload.runbookUrl } : {}),
              }
            : undefined,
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

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const EXPO_BATCH = 100; // Expo's per-request message limit

/**
 * Mobile push via the Expo push API (#1161). Disabled (returns false) unless
 * EXPO_ACCESS_TOKEN is set. Config: { owner? } limits delivery to one user's
 * devices; default is every registered device. Tokens Expo rejects with
 * DeviceNotRegistered are deleted. True when at least one ticket is ok.
 * Ok tickets are stored; lib/push-receipts.ts checks their receipts later.
 */
export async function sendPushAlert(
  config: Record<string, any>,
  payload: AlertDriverPayload
): Promise<boolean> {
  const accessToken = process.env.EXPO_ACCESS_TOKEN;
  if (!accessToken) {
    logger.warn('[AlertDrivers] push channel skipped: EXPO_ACCESS_TOKEN not set');
    return false;
  }
  try {
    const tokens = await listPushTokens(typeof config.owner === 'string' ? config.owner : undefined);
    if (tokens.length === 0) return false;

    const resolved = payload.status === 'resolved';
    const title = `${resolved ? 'RESOLVED' : payload.severity.toUpperCase()}: ${payload.title}`.slice(0, 200);
    const body = (payload.nodeName ? `${payload.nodeName}: ` : '') + (payload.message || '');
    const data = { url: payload.url, nodeId: payload.nodeId, fingerprint: payload.fingerprint };

    let ok = 0;
    const dead: string[] = [];
    const tickets: PushTicket[] = [];
    for (let i = 0; i < tokens.length; i += EXPO_BATCH) {
      const batch = tokens.slice(i, i + EXPO_BATCH);
      const res = await fetch(EXPO_PUSH_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify(
          batch.map((to) => ({
            to,
            title,
            body: body.slice(0, 500),
            data,
            sound: 'default',
            priority: payload.severity === 'critical' ? 'high' : 'default',
          }))
        ),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!res.ok) continue;
      const json = (await res.json().catch(() => null)) as {
        data?: Array<{ id?: string; status?: string; details?: { error?: string } }>;
      } | null;
      (json?.data ?? []).forEach((ticket, idx) => {
        if (ticket.status === 'ok') {
          ok++;
          if (ticket.id && batch[idx]) tickets.push({ ticketId: ticket.id, token: batch[idx]! });
        }
        else if (ticket.details?.error === 'DeviceNotRegistered' && batch[idx]) dead.push(batch[idx]!);
      });
    }
    await deletePushTokens(dead).catch(() => undefined);
    await savePushTickets(tickets).catch(() => undefined);
    return ok > 0;
  } catch {
    return false;
  }
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Email via the existing SMTP sender (lib/notifications.ts, behind the
 * per-destination SMTP breaker). Config is the channel's EmailConfigSchema
 * shape (#1160). Sends to every toAddresses entry; true when at least one
 * recipient accepted the message. Never throws; every failure is logged.
 * Subject and body show the firing or resolved status.
 */
export async function sendEmailChannelAlert(
  rawConfig: Record<string, any>,
  payload: AlertDriverPayload
): Promise<boolean> {
  const parsed = EmailConfigSchema.safeParse(rawConfig);
  if (!parsed.success) {
    logger.error('[AlertDrivers] email channel config invalid', undefined, {
      issues: parsed.error.issues.map((i) => i.path.join('.')),
    });
    return false;
  }
  const cfg = parsed.data;
  const smtp = {
    host: cfg.smtpHost,
    port: cfg.smtpPort,
    user: cfg.username,
    pass: cfg.password,
    from: cfg.fromAddress,
  };
  if (!isSmtpConfigured(smtp)) {
    logger.error('[AlertDrivers] email channel has no usable SMTP account');
    return false;
  }

  const resolved = payload.status === 'resolved';
  const label = resolved ? 'RESOLVED' : 'FIRING';
  const subject = `[SkyNet] ${label} ${payload.severity.toUpperCase()}: ${payload.title}`.slice(0, 200);
  const lines = payload.renderedText
    ? [payload.renderedText]
    : [
        `<b>${label} ${payload.severity.toUpperCase()}: ${escapeHtml(payload.title)}</b>`,
        ...(payload.nodeName ? [`Node: ${escapeHtml(payload.nodeName)}`] : []),
        ...(payload.message ? [escapeHtml(payload.message)] : []),
      ];
  if (isHttpUrl(payload.url)) lines.push(`Dashboard: <a href="${escapeHtml(payload.url)}">${escapeHtml(payload.url)}</a>`);
  if (isHttpUrl(payload.runbookUrl)) lines.push(`Runbook: <a href="${escapeHtml(payload.runbookUrl)}">${escapeHtml(payload.runbookUrl)}</a>`);
  const body = lines.join('\n');

  let delivered = 0;
  for (const to of cfg.toAddresses) {
    try {
      await sendEmailAlert(to, subject, body, { smtp });
      delivered++;
    } catch {
      // sendEmailAlert already logged the SMTP failure with recipient+subject.
    }
  }
  return delivered > 0;
}

/**
 * Dispatch a payload to one of the on-call channel types.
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
    case 'email':
      return sendEmailChannelAlert(config, payload);
    case 'push':
      return sendPushAlert(config, payload);
    default:
      // Fail loudly (#1160): an unrouted channel type must never be a silent drop.
      logger.error(`[AlertDrivers] no driver for channel type "${channelType}" - alert not delivered`);
      return false;
  }
}
