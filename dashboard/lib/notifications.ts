/**
 * Notification system for XDC NetOwn
 * Supports: Telegram, Webhook, Email (via nodemailer)
 */

import { Incident } from '@/lib/db';
import nodemailer from 'nodemailer';
import {
  getTelegramBreaker,
  getSmtpBreaker,
  PermanentDestinationError,
  RateLimitedError,
} from '@/lib/outbound-breakers';
import { logger } from '@/lib/logger';
import { escapeTelegramHtml as esc } from '@/lib/telegram-html';

export interface AlertChannel {
  type: 'telegram' | 'webhook' | 'email';
  botToken?: string;
  chatId?: string;
  url?: string;
  email?: string;
}

/**
 * Send a notification via Telegram Bot API
 */
export async function sendTelegramAlert(
  botToken: string,
  chatId: string,
  message: string
): Promise<void> {
  const token = botToken || process.env.TELEGRAM_BOT_TOKEN;
  const chat = chatId || process.env.TELEGRAM_CHAT_ID;

  if (!token || !chat) {
    throw new Error('Missing Telegram configuration (botToken/chatId)');
  }

  // #810 — breaker keyed per (botToken, chatId), not one shared 'telegram'
  // breaker: short-circuits after repeated failures to THIS destination
  // instead of always burning the full 10s timeout, without letting a dead
  // destination mute every other Telegram call site. Still throws on
  // failure (same contract as before) so callers (sendAlert/
  // sendAlertNotification) keep recording the failure rather than silently
  // swallowing it.
  await getTelegramBreaker(token, chat).execute(async () => {
    const url = `https://api.telegram.org/bot${token}/sendMessage`;

    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // #460 — never let an alert delivery hang the alert loop indefinitely
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        chat_id: chat,
        text: message,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
    });

    if (!response.ok) {
      const error = await response.text();
      const status = response.status;
      // 429 = backpressure, not an outage; a non-429 4xx is a permanent
      // per-destination problem (wrong chat, bot kicked). Neither should
      // count toward this breaker tripping — only network errors, timeouts
      // and 5xx do. See lib/outbound-breakers.ts.
      if (status === 429) throw new RateLimitedError(`Telegram API error: ${error}`);
      if (status >= 400 && status < 500) {
        throw new PermanentDestinationError(`Telegram API error: ${error}`, status);
      }
      throw new Error(`Telegram API error: ${error}`);
    }
  });
}

/**
 * Send a notification via Webhook
 */
export async function sendWebhookAlert(
  url: string,
  payload: object
): Promise<void> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'XDC-NetOwn-Alert/1.0',
    },
    // #460 — never let an alert delivery hang the alert loop indefinitely
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify(payload),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`Webhook error: ${error}`);
  }
}

/**
 * Send a notification via Email using nodemailer
 */
export interface SmtpOverride {
  host: string;
  port: number;
  user: string;
  pass: string;
  from?: string;
}

export interface SendEmailOptions {
  /** Per-channel SMTP account (#1160); falls back to the SMTP_* env vars. */
  smtp?: SmtpOverride;
  /** Extra headers, e.g. List-Unsubscribe (#1168). */
  headers?: Record<string, string>;
}

/** True when an SMTP account is available (override or SMTP_* env). */
export function isSmtpConfigured(smtp?: SmtpOverride): boolean {
  if (smtp) return Boolean(smtp.host && smtp.user && smtp.pass);
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

export async function sendEmailAlert(
  email: string,
  subject: string,
  message: string,
  opts: SendEmailOptions = {}
): Promise<void> {
  const host = opts.smtp?.host ?? process.env.SMTP_HOST;
  const port = opts.smtp?.port ?? parseInt(process.env.SMTP_PORT || '587');
  const user = opts.smtp?.user ?? process.env.SMTP_USER;
  const pass = opts.smtp?.pass ?? process.env.SMTP_PASS;
  const from = opts.smtp?.from || process.env.SMTP_FROM || 'XDC NetOwn <alerts@xdc.network>';

  if (!host || !user || !pass) {
    console.warn(`Email alert skipped (SMTP not configured): ${subject} → ${email}`);
    return;
  }

  // #810 — bound the SMTP round-trip so a hanging server can actually be
  // counted as a breaker failure instead of hanging the alert loop
  // indefinitely (nodemailer has no timeout by default).
  const transporter = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 10_000,
  });

  // Breaker keyed per (host, account, recipient): short-circuits after
  // repeated failures to THIS destination instead of retrying the full
  // connect+send sequence on every alert during an incident, without a
  // permanently-bouncing recipient muting delivery to anyone else on the
  // same SMTP account. Still throws on failure/OPEN state (same contract as
  // before) so callers keep recording the failure.
  try {
    await getSmtpBreaker(host, user, email).execute(async () => {
      try {
        return await transporter.sendMail({
          from,
          to: email,
          subject,
          text: message.replace(/<[^>]+>/g, ''), // strip HTML for plain text
          html: message.replace(/\n/g, '<br>'),
          ...(opts.headers ? { headers: opts.headers } : {}),
        });
      } catch (err: any) {
        // SMTP reply codes are the inverse of HTTP's: 5xx is a PERMANENT
        // failure (bad recipient, policy rejection, auth), 4xx is a
        // TEMPORARY negative completion (try again later) — so only the
        // 5xx case is a per-destination problem that must not trip the
        // breaker. Connection-level errors (no responseCode: ECONNREFUSED,
        // ETIMEDOUT, ESOCKET, ...) and 4xx count as real failures.
        if (typeof err?.responseCode === 'number' && err.responseCode >= 500) {
          throw new PermanentDestinationError(
            `SMTP permanent failure (${err.responseCode}): ${err.message}`,
            err.responseCode
          );
        }
        throw err;
      }
    });
  } catch (err) {
    logger.error(
      `SMTP send failed (to=${email}, subject="${subject}")`,
      err instanceof Error ? err : new Error(String(err))
    );
    throw err;
  }
}

/**
 * Send alert to multiple channels
 */
export async function sendAlert(
  incident: Incident,
  channels: AlertChannel[]
): Promise<{ channel: string; success: boolean; error?: string }[]> {
  const message = formatAlertMessage(incident);
  const results: { channel: string; success: boolean; error?: string }[] = [];

  for (const channel of channels) {
    try {
      switch (channel.type) {
        case 'telegram': {
          const token = channel.botToken || process.env.TELEGRAM_BOT_TOKEN || '';
          const chat = channel.chatId || process.env.TELEGRAM_CHAT_ID || '';
          if (!token || !chat) {
            throw new Error('Missing Telegram configuration');
          }
          await sendTelegramAlert(token, chat, message);
          results.push({ channel: 'telegram', success: true });
          break;
        }

        case 'webhook':
          if (!channel.url) {
            throw new Error('Missing webhook URL');
          }
          await sendWebhookAlert(channel.url, {
            incident,
            message,
            timestamp: new Date().toISOString(),
          });
          results.push({ channel: 'webhook', success: true });
          break;

        case 'email': {
          const emailAddr = channel.email || process.env.ALERT_EMAIL;
          if (!emailAddr) {
            throw new Error('Missing email address');
          }
          await sendEmailAlert(
            emailAddr,
            `XDC NetOwn Alert: ${incident.title}`,
            message
          );
          results.push({ channel: 'email', success: true });
          break;
        }

        default:
          throw new Error(`Unknown channel type: ${channel.type}`);
      }
    } catch (err: any) {
      results.push({ channel: channel.type, success: false, error: err.message });
    }
  }

  return results;
}

/**
 * Format incident as alert message
 */
function formatAlertMessage(incident: Incident): string {
  const severityEmoji = {
    critical: '🚨',
    warning: '⚠️',
    info: 'ℹ️',
  };

  return `
${severityEmoji[incident.severity]} <b>XDC NetOwn Alert</b>

<b>Type:</b> ${esc(incident.type)}
<b>Severity:</b> ${esc(incident.severity.toUpperCase())}
<b>Node:</b> ${esc(incident.node_id)}
<b>Title:</b> ${esc(incident.title)}

${esc(incident.description || '')}

Detected: ${new Date(incident.detected_at).toLocaleString()}
  `.trim();
}

/**
 * Check if alert should be triggered based on cooldown
 */
export function shouldTriggerAlert(
  lastTriggeredAt: Date | null,
  cooldownMinutes: number
): boolean {
  if (!lastTriggeredAt) return true;

  const cooldownMs = cooldownMinutes * 60 * 1000;
  const timeSinceLastTrigger = Date.now() - new Date(lastTriggeredAt).getTime();

  return timeSinceLastTrigger >= cooldownMs;
}

/**
 * Send alert notification to a specific channel
 */
export async function sendAlertNotification(
  channel: 'telegram' | 'email' | 'slack' | 'webhook',
  alert: {
    id: number;
    type: string;
    severity: 'critical' | 'warning' | 'info';
    title: string;
    description?: string;
    nodeName?: string;
    detectedAt: Date;
  }
): Promise<void> {
  const severityEmoji = {
    critical: '🚨',
    warning: '⚠️',
    info: 'ℹ️',
  };

  const message = `
${severityEmoji[alert.severity]} <b>XDC SkyNet Alert</b>

<b>Type:</b> ${esc(alert.type)}
<b>Severity:</b> ${esc(alert.severity.toUpperCase())}
${alert.nodeName ? `<b>Node:</b> ${esc(alert.nodeName)}` : ''}
<b>Title:</b> ${esc(alert.title)}

${esc(alert.description || '')}

Detected: ${new Date(alert.detectedAt).toLocaleString()}
  `.trim();

  switch (channel) {
    case 'telegram':
      await sendTelegramAlert(
        process.env.TELEGRAM_BOT_TOKEN || '',
        process.env.TELEGRAM_CHAT_ID || '',
        message
      );
      break;

    case 'email':
      await sendEmailAlert(
        process.env.ALERT_EMAIL || '',
        `XDC SkyNet Alert: ${alert.title}`,
        message
      );
      break;

    case 'slack':
      // Slack webhook URL should be in env
      const slackWebhook = process.env.SLACK_WEBHOOK_URL;
      if (!slackWebhook) {
        throw new Error('Slack webhook URL not configured');
      }
      await sendWebhookAlert(slackWebhook, {
        text: message.replace(/<[^>]+>/g, ''),
        blocks: [
          {
            type: 'section',
            text: {
              type: 'mrkdwn',
              text: `*${severityEmoji[alert.severity]} ${alert.title}*\n${alert.description || ''}`,
            },
          },
        ],
      });
      break;

    case 'webhook':
      const webhookUrl = process.env.ALERT_WEBHOOK_URL;
      if (!webhookUrl) {
        throw new Error('Alert webhook URL not configured');
      }
      await sendWebhookAlert(webhookUrl, {
        alert,
        message,
        timestamp: new Date().toISOString(),
      });
      break;

    default:
      throw new Error(`Unknown channel: ${channel}`);
  }
}
