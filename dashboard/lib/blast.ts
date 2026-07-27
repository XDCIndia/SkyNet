/**
 * Blast broadcast dispatch — foundation-to-operator network-wide alerts
 * (EPIC #499, second half; the banner half landed with migration 118).
 *
 * A foundation admin posts a signed request to POST /api/v2/admin/broadcasts;
 * the broadcast is fanned out to every registered node × every active alert
 * channel (Telegram/webhook — the drivers that exist today), tracked in
 * skynet.broadcast_deliveries (migration 210) as one row per
 * (broadcast, node, channel) with sent/failed/acked status so operator
 * compliance is measurable.
 *
 * Design rules:
 * - Signing: HMAC-SHA256 of the raw request body with BLAST_SIGNING_SECRET,
 *   compared timing-safe. Pure helpers (signBlastBody/verifyBlastSignature)
 *   are DB-free for unit tests.
 * - Silences: critical blasts are delivered regardless; info/warning blasts
 *   skip nodes whose operator silenced the `broadcast` alert type (#496).
 *   Silenced rows stay `pending` — they are suppressed, not failed.
 * - Retry: failed rows are retried by the BroadcastDeliveryRetry background
 *   job with exponential backoff (nextBlastRetryDelayMs) until
 *   BLAST_MAX_ATTEMPTS, and on demand via the resend route.
 * - Drivers never throw into the caller: per-row failures are recorded on
 *   the delivery row (status='failed', last_error) and summarized.
 */

import { createHmac, timingSafeEqual } from 'crypto';
import { query } from '@/lib/db';
import { sendTelegramAlert, sendWebhookAlertDurable } from '@/lib/alert-delivery';
import { matchesAnySilence, type AlertSilence } from '@/lib/alert-silences';
import { escapeHtml, type Broadcast, type BroadcastSeverity } from '@/lib/broadcasts';
import { broadcastAlert } from '@/lib/websocket';
import { logger } from '@/lib/logger';

// ─────────────────────────────────────────────────────────────────────────────
// Signing — HMAC-SHA256 over the raw request body
// ─────────────────────────────────────────────────────────────────────────────

/** Header carrying the foundation signature: "sha256=<hex hmac>". */
export const BLAST_SIGNATURE_HEADER = 'x-skynet-blast-signature';

export function signBlastBody(secret: string, rawBody: string): string {
  const hmac = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  return `sha256=${hmac}`;
}

/**
 * Timing-safe verification of a blast signature. Accepts the canonical
 * "sha256=<hex>" form and a bare hex digest; anything else (missing header,
 * wrong length, non-hex) fails closed.
 */
export function verifyBlastSignature(
  secret: string,
  rawBody: string,
  headerValue: string | null | undefined
): boolean {
  if (!secret || !headerValue) return false;
  const expected = signBlastBody(secret, rawBody);
  const normalized = headerValue.trim().toLowerCase();
  const candidate = normalized.startsWith('sha256=') ? normalized : `sha256=${normalized}`;
  const a = Buffer.from(candidate);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// ─────────────────────────────────────────────────────────────────────────────
// Retry policy
// ─────────────────────────────────────────────────────────────────────────────

export const BLAST_MAX_ATTEMPTS = 5;
export const BLAST_RETRY_BASE_MS = 30_000;
export const BLAST_RETRY_MAX_MS = 30 * 60_000;

/**
 * Exponential backoff for delivery attempt N (1-based): 30s, 60s, 120s, …
 * capped at 30 min. Pure so the retry sweep and tests share one policy.
 */
export function nextBlastRetryDelayMs(attempts: number): number {
  const n = Math.max(1, Math.floor(attempts));
  return Math.min(BLAST_RETRY_BASE_MS * 2 ** (n - 1), BLAST_RETRY_MAX_MS);
}

/**
 * Silence policy: critical security blasts are delivered regardless of
 * silences; lower severities respect an operator's `broadcast` opt-out.
 */
export function isBlastDeliverable(severity: BroadcastSeverity, silenced: boolean): boolean {
  if (severity === 'critical') return true;
  return !silenced;
}

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

export interface BlastChannel {
  id: string;
  channel_type: 'telegram' | 'webhook';
  config: Record<string, any>;
}

export interface BlastDeliveryRow {
  id: number;
  broadcast_id: number;
  node_id: string;
  node_name?: string;
  channel_type: 'telegram' | 'webhook';
  status: 'pending' | 'sent' | 'failed' | 'acked';
  attempts: number;
  last_error: string | null;
  updated_at: string | Date;
}

export interface BlastDispatchSummary {
  deliveries: number;
  sent: number;
  failed: number;
  /** Suppressed by an operator silence (non-critical broadcasts only). */
  silenced: number;
}

export interface BlastAudience {
  nodes: number;
  channels: number;
  deliveries: number;
}

// ─────────────────────────────────────────────────────────────────────────────
// Message formatting
// ─────────────────────────────────────────────────────────────────────────────

const SEVERITY_EMOJI: Record<BroadcastSeverity, string> = {
  critical: '🚨',
  warning: '⚠️',
  info: 'ℹ️',
};

/**
 * Telegram HTML for one node's blast copy. Broadcast fields are
 * admin-authored but still escaped — a stray `<` would make the Bot API
 * reject the whole message (same rule as lib/broadcasts).
 */
export function formatBlastTelegramMessage(
  broadcast: Pick<Broadcast, 'title' | 'body' | 'severity' | 'link'>,
  nodeName?: string
): string {
  return [
    `${SEVERITY_EMOJI[broadcast.severity]} <b>XDC SkyNet Network Broadcast</b>`,
    '',
    `<b>${escapeHtml(broadcast.title)}</b>`,
    '',
    escapeHtml(broadcast.body),
    nodeName ? `\n<b>Node:</b> ${escapeHtml(nodeName)}` : '',
    broadcast.link ? `\n<a href="${escapeHtml(broadcast.link)}">Details</a>` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

// ─────────────────────────────────────────────────────────────────────────────
// Audience + fan-out
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Load the active channels a blast can fan out to. Only telegram/webhook —
 * the drivers that exist today; other channel types join as their drivers
 * land (channels issue).
 */
export async function loadBlastChannels(): Promise<BlastChannel[]> {
  const result = await query(
    `SELECT id, channel_type, config
       FROM skynet.alert_channels
      WHERE is_active = true
        AND channel_type IN ('telegram', 'webhook')`
  );
  return result.rows as BlastChannel[];
}

/**
 * Dry-run audience for the compose form: every registered (active) node ×
 * every blast-capable channel.
 */
export async function getBlastAudience(): Promise<BlastAudience> {
  const [nodesResult, channelsResult] = await Promise.all([
    query(`SELECT COUNT(*)::int AS n FROM skynet.nodes WHERE is_active = true`),
    query(
      `SELECT COUNT(*)::int AS n FROM skynet.alert_channels
        WHERE is_active = true AND channel_type IN ('telegram', 'webhook')`
    ),
  ]);
  const nodes = Number(nodesResult.rows[0]?.n ?? 0);
  const channels = Number(channelsResult.rows[0]?.n ?? 0);
  return { nodes, channels, deliveries: nodes * channels };
}

/**
 * Create one pending delivery row per (registered node, blast-capable
 * channel). Idempotent via the (broadcast_id, node_id, channel_type) unique
 * constraint — re-running never duplicates rows.
 */
export async function createBlastDeliveries(broadcastId: number): Promise<number> {
  const result = await query(
    `INSERT INTO skynet.broadcast_deliveries (broadcast_id, node_id, channel_type)
       SELECT $1, n.id, c.channel_type
         FROM skynet.nodes n
         CROSS JOIN skynet.alert_channels c
        WHERE n.is_active = true
          AND c.is_active = true
          AND c.channel_type IN ('telegram', 'webhook')
       ON CONFLICT ON CONSTRAINT broadcast_deliveries_unique DO NOTHING`,
    [broadcastId]
  );
  return result.rowCount ?? 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// Delivery
// ─────────────────────────────────────────────────────────────────────────────

async function loadActiveSilences(): Promise<AlertSilence[]> {
  try {
    const result = await query(
      `SELECT id, matchers, starts_at, ends_at, reason, created_by
         FROM skynet.alert_silences
        WHERE ends_at > NOW() AND starts_at <= NOW()`
    );
    return result.rows as AlertSilence[];
  } catch (err: any) {
    // Degrade open (same rule as the alert engine): a missing silences table
    // must never suppress a broadcast.
    if (err?.code === '42P01' || err?.message?.includes('does not exist')) return [];
    throw err;
  }
}

async function loadChannelsByType(): Promise<Map<string, BlastChannel[]>> {
  const channels = await loadBlastChannels();
  const byType = new Map<string, BlastChannel[]>();
  for (const ch of channels) {
    const list = byType.get(ch.channel_type) ?? [];
    list.push(ch);
    byType.set(ch.channel_type, list);
  }
  return byType;
}

/**
 * Deliver one delivery row through its channel. Returns the error message on
 * failure, null on success. Never throws — driver and config problems are
 * reported so the row can be marked failed with a useful last_error.
 */
async function deliverBlastToChannel(
  channel: BlastChannel | undefined,
  channelType: string,
  broadcast: Pick<Broadcast, 'id' | 'title' | 'body' | 'severity' | 'link'>,
  node: { id: string; name?: string }
): Promise<string | null> {
  if (!channel) return `no active ${channelType} channel configured`;

  try {
    if (channel.channel_type === 'telegram') {
      const botToken = channel.config.botToken || channel.config.bot_token || process.env.TELEGRAM_BOT_TOKEN;
      const chatId = channel.config.chatId || channel.config.chat_id || process.env.TELEGRAM_CHAT_ID;
      if (!botToken || !chatId) return 'telegram channel missing botToken/chatId';
      const ok = await sendTelegramAlert(botToken, chatId, formatBlastTelegramMessage(broadcast, node.name));
      return ok ? null : 'telegram API rejected the message';
    }

    if (channel.channel_type === 'webhook') {
      const url = channel.config.url || process.env.WEBHOOK_URL;
      if (!url) return 'webhook channel missing url';
      const payload = {
        type: 'network_broadcast',
        broadcast: {
          id: broadcast.id,
          severity: broadcast.severity,
          title: broadcast.title,
          body: broadcast.body,
          link: broadcast.link,
        },
        node,
        timestamp: new Date().toISOString(),
      };
      const ok = await sendWebhookAlertDurable(url, payload, channel.config.secret, channel.id);
      return ok ? null : 'webhook delivery failed';
    }

    return `unsupported channel type: ${channel.channel_type}`;
  } catch (err: any) {
    return err?.message ?? String(err);
  }
}

/**
 * Attempt a batch of pending/failed delivery rows for a broadcast: silence
 * gate (non-critical only), per-channel delivery, per-row status update.
 * Shared by the initial dispatch, the resend route, and the retry sweep.
 */
async function attemptDeliveries(
  broadcast: Pick<Broadcast, 'id' | 'title' | 'body' | 'severity' | 'link'>,
  rows: BlastDeliveryRow[]
): Promise<BlastDispatchSummary> {
  const summary: BlastDispatchSummary = { deliveries: rows.length, sent: 0, failed: 0, silenced: 0 };
  if (rows.length === 0) return summary;

  const silences = broadcast.severity === 'critical' ? [] : await loadActiveSilences();
  const channelsByType = await loadChannelsByType();

  for (const row of rows) {
    const silenced =
      matchesAnySilence(silences, {
        node_id: row.node_id,
        type: 'broadcast',
        severity: broadcast.severity,
      }) !== null;

    if (!isBlastDeliverable(broadcast.severity, silenced)) {
      // Suppressed by the operator's broadcast opt-out — leave the row
      // pending so the dashboard shows it as deliberately not sent.
      summary.silenced++;
      continue;
    }

    const channel = (channelsByType.get(row.channel_type) ?? [])[0];
    const error = await deliverBlastToChannel(channel, row.channel_type, broadcast, {
      id: row.node_id,
      name: row.node_name,
    });

    if (error === null) {
      summary.sent++;
      await query(
        `UPDATE skynet.broadcast_deliveries
            SET status = 'sent', attempts = attempts + 1, last_error = NULL, updated_at = NOW()
          WHERE id = $1`,
        [row.id]
      );
    } else {
      summary.failed++;
      await query(
        `UPDATE skynet.broadcast_deliveries
            SET status = 'failed', attempts = attempts + 1, last_error = $2, updated_at = NOW()
          WHERE id = $1`,
        [row.id, error.slice(0, 500)]
      );
    }
  }

  return summary;
}

/**
 * Fan a broadcast out to every pending delivery row and record the dispatch
 * time. Also pushes the broadcast onto the WS alert feed so dashboard users
 * see it live (nodeId 'network' — it is not node-scoped).
 */
export async function dispatchBroadcast(
  broadcast: Pick<Broadcast, 'id' | 'title' | 'body' | 'severity' | 'link'>
): Promise<BlastDispatchSummary> {
  const pending = await query(
    `SELECT d.id, d.broadcast_id, d.node_id, n.name AS node_name,
            d.channel_type, d.status, d.attempts, d.last_error, d.updated_at
       FROM skynet.broadcast_deliveries d
       LEFT JOIN skynet.nodes n ON n.id = d.node_id
      WHERE d.broadcast_id = $1 AND d.status = 'pending'
      ORDER BY d.id`,
    [broadcast.id]
  );

  const summary = await attemptDeliveries(broadcast, pending.rows as BlastDeliveryRow[]);

  await query(`UPDATE skynet.broadcasts SET sent_at = NOW() WHERE id = $1`, [broadcast.id]);

  try {
    broadcastAlert({
      alertId: `broadcast-${broadcast.id}`,
      nodeId: 'network',
      severity: broadcast.severity,
      title: broadcast.title,
      message: broadcast.body,
    });
  } catch {
    // WS layer unavailable (tests, edge runtime) — the banner polls anyway.
  }

  return summary;
}

/**
 * On-demand resend of a broadcast's failed deliveries (admin "resend
 * failed" button). Ignores the backoff window — the admin asked explicitly.
 */
export async function resendFailedDeliveries(broadcastId: number): Promise<BlastDispatchSummary> {
  const broadcastResult = await query(
    `SELECT id, title, body, severity, link FROM skynet.broadcasts WHERE id = $1`,
    [broadcastId]
  );
  if (broadcastResult.rows.length === 0) {
    throw new Error(`Broadcast ${broadcastId} not found`);
  }

  const failed = await query(
    `SELECT d.id, d.broadcast_id, d.node_id, n.name AS node_name,
            d.channel_type, d.status, d.attempts, d.last_error, d.updated_at
       FROM skynet.broadcast_deliveries d
       LEFT JOIN skynet.nodes n ON n.id = d.node_id
      WHERE d.broadcast_id = $1 AND d.status = 'failed'
      ORDER BY d.id`,
    [broadcastId]
  );

  return attemptDeliveries(broadcastResult.rows[0], failed.rows as BlastDeliveryRow[]);
}

/**
 * Retry sweep for the BroadcastDeliveryRetry background job: re-attempt
 * failed deliveries whose backoff window (nextBlastRetryDelayMs on the
 * attempt count) has elapsed, until BLAST_MAX_ATTEMPTS is reached. Rows that
 * exhaust the budget stay failed with their last_error for the dashboard.
 */
export async function retryDueFailedDeliveries(
  now: Date = new Date(),
  limit = 200
): Promise<BlastDispatchSummary> {
  const empty: BlastDispatchSummary = { deliveries: 0, sent: 0, failed: 0, silenced: 0 };

  let result;
  try {
    result = await query(
      `SELECT d.id, d.broadcast_id, d.node_id, n.name AS node_name,
              d.channel_type, d.status, d.attempts, d.last_error, d.updated_at,
              b.title, b.body, b.severity, b.link
         FROM skynet.broadcast_deliveries d
         JOIN skynet.broadcasts b ON b.id = d.broadcast_id
         LEFT JOIN skynet.nodes n ON n.id = d.node_id
        WHERE d.status = 'failed'
          AND d.attempts < ${BLAST_MAX_ATTEMPTS}
        ORDER BY d.updated_at
        LIMIT $1`,
      [limit]
    );
  } catch (err: any) {
    // Migration 209 not applied yet — idle quietly like the other jobs.
    if (err?.code === '42P01' || err?.message?.includes('does not exist')) return empty;
    throw err;
  }

  const due = (result.rows as any[]).filter((row) => {
    const updatedAt = new Date(row.updated_at).getTime();
    if (Number.isNaN(updatedAt)) return false;
    return now.getTime() - updatedAt >= nextBlastRetryDelayMs(Number(row.attempts));
  });
  if (due.length === 0) return empty;

  // Group by broadcast so each one is attempted with its own payload/severity.
  const byBroadcast = new Map<number, { broadcast: any; rows: BlastDeliveryRow[] }>();
  for (const row of due) {
    let entry = byBroadcast.get(row.broadcast_id);
    if (!entry) {
      entry = {
        broadcast: {
          id: row.broadcast_id,
          title: row.title,
          body: row.body,
          severity: row.severity,
          link: row.link,
        },
        rows: [],
      };
      byBroadcast.set(row.broadcast_id, entry);
    }
    entry.rows.push(row);
  }

  const summary: BlastDispatchSummary = { deliveries: 0, sent: 0, failed: 0, silenced: 0 };
  for (const { broadcast, rows } of byBroadcast.values()) {
    try {
      const part = await attemptDeliveries(broadcast, rows);
      summary.deliveries += part.deliveries;
      summary.sent += part.sent;
      summary.failed += part.failed;
      summary.silenced += part.silenced;
    } catch (err: any) {
      logger.warn('[Blast] retry sweep failed for broadcast', {
        broadcastId: broadcast.id,
        message: err?.message ?? String(err),
      });
    }
  }

  return summary;
}
