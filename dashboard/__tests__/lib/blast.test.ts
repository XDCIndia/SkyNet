/**
 * Tests for the blast broadcast dispatch layer (EPIC #499, lib/blast.ts):
 * HMAC signature sign/verify, retry backoff policy, silence bypass rule,
 * Telegram message escaping, and the DB-backed fan-out (via mockQuery,
 * routed by SQL text like the alert-engine tests).
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  signBlastBody,
  verifyBlastSignature,
  nextBlastRetryDelayMs,
  isBlastDeliverable,
  formatBlastTelegramMessage,
  createBlastDeliveries,
  getBlastAudience,
  dispatchBroadcast,
  resendFailedDeliveries,
  retryDueFailedDeliveries,
  BLAST_MAX_ATTEMPTS,
  BLAST_RETRY_BASE_MS,
  BLAST_RETRY_MAX_MS,
} from '@/lib/blast';
import { mockQuery } from '@/lib/test-utils';

const sendTelegramAlert = vi.fn();
const sendWebhookAlertDurable = vi.fn();

vi.mock('@/lib/alert-delivery', () => ({
  sendTelegramAlert: (...args: unknown[]) => sendTelegramAlert(...args),
  sendWebhookAlertDurable: (...args: unknown[]) => sendWebhookAlertDurable(...args),
}));

vi.mock('@/lib/websocket', () => ({
  broadcastAlert: vi.fn(),
}));

const BROADCAST = {
  id: 7,
  title: 'Upgrade to XDC v2.6.8',
  body: 'Mandatory security patch <before> epoch N',
  severity: 'warning' as const,
  link: 'https://example.com/upgrade',
};

const TELEGRAM_CHANNEL = {
  id: 'ch-tg',
  channel_type: 'telegram',
  config: { botToken: 'tok', chatId: 'chat' },
};
const WEBHOOK_CHANNEL = {
  id: 'ch-wh',
  channel_type: 'webhook',
  config: { url: 'https://ops.example.com/hook' },
};

function deliveryRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    broadcast_id: BROADCAST.id,
    node_id: 'node-a',
    node_name: 'Node A',
    channel_type: 'telegram',
    status: 'pending',
    attempts: 0,
    last_error: null,
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

/**
 * SQL-text-routed mock covering every statement lib/blast issues. Tests
 * override `tables` to shape rows per query family.
 */
function routeQueries(tables: {
  pending?: any[];
  failed?: any[];
  channels?: any[];
  silences?: any[];
  broadcast?: any[];
  failedJoin?: any[];
  nodeCount?: number;
  channelCount?: number;
  insertRowCount?: number;
}) {
  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('INSERT INTO skynet.broadcast_deliveries')) {
      return { rows: [], rowCount: tables.insertRowCount ?? 0 };
    }
    if (sql.includes("d.status = 'pending'")) return { rows: tables.pending ?? [], rowCount: 0 };
    if (sql.includes("d.status = 'failed'\n          AND d.attempts") || sql.includes('AND d.attempts <')) {
      return { rows: tables.failedJoin ?? [], rowCount: 0 };
    }
    if (sql.includes("d.status = 'failed'")) return { rows: tables.failed ?? [], rowCount: 0 };
    if (sql.includes('FROM skynet.broadcasts WHERE id')) {
      return { rows: tables.broadcast ?? [], rowCount: 0 };
    }
    if (sql.includes('FROM skynet.alert_channels')) {
      if (sql.includes('COUNT(*)')) {
        return { rows: [{ n: tables.channelCount ?? 0 }], rowCount: 0 };
      }
      return { rows: tables.channels ?? [], rowCount: 0 };
    }
    if (sql.includes('FROM skynet.nodes')) {
      return { rows: [{ n: tables.nodeCount ?? 0 }], rowCount: 0 };
    }
    if (sql.includes('FROM skynet.alert_silences')) {
      return { rows: tables.silences ?? [], rowCount: 0 };
    }
    // UPDATE statements (delivery status, broadcasts.sent_at)
    return { rows: [], rowCount: 1 };
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  sendTelegramAlert.mockResolvedValue(true);
  sendWebhookAlertDurable.mockResolvedValue(true);
});

// ─────────────────────────────────────────────────────────────────────────────
// Signing
// ─────────────────────────────────────────────────────────────────────────────

describe('blast signature (#499)', () => {
  const secret = 'foundation-secret';
  const body = JSON.stringify({ title: 't', body: 'b' });

  it('round-trips a valid signature', () => {
    const sig = signBlastBody(secret, body);
    expect(sig.startsWith('sha256=')).toBe(true);
    expect(verifyBlastSignature(secret, body, sig)).toBe(true);
  });

  it('accepts a bare hex digest as well as the sha256= form', () => {
    const sig = signBlastBody(secret, body).slice('sha256='.length);
    expect(verifyBlastSignature(secret, body, sig)).toBe(true);
  });

  it('rejects a wrong secret', () => {
    const sig = signBlastBody('other-secret', body);
    expect(verifyBlastSignature(secret, body, sig)).toBe(false);
  });

  it('rejects a tampered body', () => {
    const sig = signBlastBody(secret, body);
    expect(verifyBlastSignature(secret, body.replace('t', 'x'), sig)).toBe(false);
  });

  it('rejects missing, malformed, and empty headers', () => {
    expect(verifyBlastSignature(secret, body, null)).toBe(false);
    expect(verifyBlastSignature(secret, body, undefined)).toBe(false);
    expect(verifyBlastSignature(secret, body, '')).toBe(false);
    expect(verifyBlastSignature(secret, body, 'sha256=zzz')).toBe(false);
    expect(verifyBlastSignature(secret, body, 'sha256=abcd')).toBe(false);
  });

  it('rejects when the secret itself is empty', () => {
    const sig = signBlastBody(secret, body);
    expect(verifyBlastSignature('', body, sig)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Retry policy
// ─────────────────────────────────────────────────────────────────────────────

describe('nextBlastRetryDelayMs (#499)', () => {
  it('doubles from the base delay per attempt', () => {
    expect(nextBlastRetryDelayMs(1)).toBe(BLAST_RETRY_BASE_MS);
    expect(nextBlastRetryDelayMs(2)).toBe(BLAST_RETRY_BASE_MS * 2);
    expect(nextBlastRetryDelayMs(3)).toBe(BLAST_RETRY_BASE_MS * 4);
  });

  it('caps at the max delay', () => {
    expect(nextBlastRetryDelayMs(20)).toBe(BLAST_RETRY_MAX_MS);
  });

  it('treats attempt 0 as the first attempt', () => {
    expect(nextBlastRetryDelayMs(0)).toBe(BLAST_RETRY_BASE_MS);
  });
});

describe('isBlastDeliverable (#499)', () => {
  it('delivers critical blasts regardless of silences', () => {
    expect(isBlastDeliverable('critical', true)).toBe(true);
    expect(isBlastDeliverable('critical', false)).toBe(true);
  });

  it('respects silences for warning and info', () => {
    expect(isBlastDeliverable('warning', true)).toBe(false);
    expect(isBlastDeliverable('warning', false)).toBe(true);
    expect(isBlastDeliverable('info', true)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Message formatting
// ─────────────────────────────────────────────────────────────────────────────

describe('formatBlastTelegramMessage (#499)', () => {
  it('escapes HTML in title and body for parse_mode=HTML', () => {
    const msg = formatBlastTelegramMessage(BROADCAST, 'Node A');
    expect(msg).toContain('&lt;before&gt;');
    expect(msg).not.toContain('<before>');
    expect(msg).toContain('<b>Upgrade to XDC v2.6.8</b>');
    expect(msg).toContain('<b>Node:</b> Node A');
    expect(msg).toContain('href="https://example.com/upgrade"');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Fan-out + delivery tracking
// ─────────────────────────────────────────────────────────────────────────────

describe('createBlastDeliveries (#499)', () => {
  it('fans out one row per node × channel, idempotently', async () => {
    routeQueries({ insertRowCount: 6 });
    const created = await createBlastDeliveries(7);
    expect(created).toBe(6);

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('CROSS JOIN skynet.alert_channels');
    expect(sql).toContain('ON CONFLICT ON CONSTRAINT broadcast_deliveries_unique DO NOTHING');
    expect(params).toEqual([7]);
  });
});

describe('getBlastAudience (#499)', () => {
  it('reports nodes × channels as the dry-run reach', async () => {
    routeQueries({ nodeCount: 12, channelCount: 3 });
    const audience = await getBlastAudience();
    expect(audience).toEqual({ nodes: 12, channels: 3, deliveries: 36 });
  });
});

describe('dispatchBroadcast (#499)', () => {
  it('delivers pending rows and records sent/failed per channel', async () => {
    routeQueries({
      pending: [
        deliveryRow({ id: 1, node_id: 'node-a', channel_type: 'telegram' }),
        deliveryRow({ id: 2, node_id: 'node-b', node_name: 'Node B', channel_type: 'webhook' }),
      ],
      channels: [TELEGRAM_CHANNEL, WEBHOOK_CHANNEL],
      silences: [],
    });
    sendWebhookAlertDurable.mockResolvedValue(false);

    const summary = await dispatchBroadcast(BROADCAST);

    expect(summary).toEqual({ deliveries: 2, sent: 1, failed: 1, silenced: 0 });
    expect(sendTelegramAlert).toHaveBeenCalledTimes(1);
    expect(sendWebhookAlertDurable).toHaveBeenCalledTimes(1);

    const updates = mockQuery.mock.calls.filter(([sql]) =>
      sql.includes('UPDATE skynet.broadcast_deliveries')
    );
    expect(updates).toHaveLength(2);
    expect(updates[0][0]).toContain("status = 'sent'");
    expect(updates[0][1]).toEqual([1]);
    expect(updates[1][0]).toContain("status = 'failed'");
    expect(updates[1][1][0]).toBe(2);
    expect(typeof updates[1][1][1]).toBe('string'); // last_error recorded

    // sent_at stamped on the broadcast
    const stamp = mockQuery.mock.calls.find(
      ([sql]) => sql.includes('UPDATE skynet.broadcasts SET sent_at')
    );
    expect(stamp?.[1]).toEqual([BROADCAST.id]);
  });

  it('marks a row failed when the channel has no usable config', async () => {
    routeQueries({
      pending: [deliveryRow({ id: 1, channel_type: 'telegram' })],
      channels: [{ id: 'ch-tg', channel_type: 'telegram', config: {} }],
      silences: [],
    });
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;

    const summary = await dispatchBroadcast(BROADCAST);

    expect(summary.failed).toBe(1);
    expect(sendTelegramAlert).not.toHaveBeenCalled();
  });

  it('skips silenced nodes for non-critical broadcasts (row stays pending)', async () => {
    routeQueries({
      pending: [
        deliveryRow({ id: 1, node_id: 'node-a', channel_type: 'telegram' }),
        deliveryRow({ id: 2, node_id: 'node-b', channel_type: 'telegram' }),
      ],
      channels: [TELEGRAM_CHANNEL],
      silences: [
        {
          id: 1,
          matchers: [
            { name: 'node_id', value: 'node-a' },
            { name: 'type', value: 'broadcast' },
          ],
          starts_at: new Date(Date.now() - 60_000).toISOString(),
          ends_at: new Date(Date.now() + 60_000).toISOString(),
          reason: 'operator opted out',
          created_by: 'node-a',
        },
      ],
    });

    const summary = await dispatchBroadcast(BROADCAST);

    expect(summary).toEqual({ deliveries: 2, sent: 1, failed: 0, silenced: 1 });
    expect(sendTelegramAlert).toHaveBeenCalledTimes(1); // node-b only
    // The silenced row is never touched (stays pending, not failed).
    const updates = mockQuery.mock.calls.filter(([sql]) =>
      sql.includes('UPDATE skynet.broadcast_deliveries')
    );
    expect(updates).toHaveLength(1);
    expect(updates[0][1]).toEqual([2]);
  });

  it('delivers critical blasts to silenced nodes and never loads silences', async () => {
    routeQueries({
      pending: [deliveryRow({ id: 1, node_id: 'node-a', channel_type: 'telegram' })],
      channels: [TELEGRAM_CHANNEL],
    });

    const summary = await dispatchBroadcast({ ...BROADCAST, severity: 'critical' });

    expect(summary).toEqual({ deliveries: 1, sent: 1, failed: 0, silenced: 0 });
    const silenceQueries = mockQuery.mock.calls.filter(([sql]) =>
      sql.includes('FROM skynet.alert_silences')
    );
    expect(silenceQueries).toHaveLength(0);
  });
});

describe('resendFailedDeliveries (#499)', () => {
  it('throws when the broadcast does not exist', async () => {
    routeQueries({ broadcast: [] });
    await expect(resendFailedDeliveries(404)).rejects.toThrow('Broadcast 404 not found');
  });

  it('re-attempts only failed rows', async () => {
    routeQueries({
      broadcast: [BROADCAST],
      failed: [deliveryRow({ id: 9, status: 'failed', attempts: 2, channel_type: 'telegram' })],
      channels: [TELEGRAM_CHANNEL],
      silences: [],
    });

    const summary = await resendFailedDeliveries(BROADCAST.id);

    expect(summary).toEqual({ deliveries: 1, sent: 1, failed: 0, silenced: 0 });
    const fetchCall = mockQuery.mock.calls.find(
      ([sql]) => sql.includes("d.status = 'failed'") && sql.includes('d.broadcast_id = $1')
    );
    expect(fetchCall?.[1]).toEqual([BROADCAST.id]);
  });
});

describe('retryDueFailedDeliveries (#499)', () => {
  function joinedRow(overrides: Record<string, unknown> = {}) {
    return {
      ...deliveryRow({ status: 'failed', attempts: 1 }),
      title: BROADCAST.title,
      body: BROADCAST.body,
      severity: BROADCAST.severity,
      link: BROADCAST.link,
      ...overrides,
    };
  }

  it('retries rows whose backoff window has elapsed', async () => {
    const longAgo = new Date(Date.now() - 10 * 60_000).toISOString();
    routeQueries({
      failedJoin: [joinedRow({ id: 1, attempts: 1, updated_at: longAgo })],
      channels: [TELEGRAM_CHANNEL],
      silences: [],
    });

    const summary = await retryDueFailedDeliveries();

    expect(summary).toEqual({ deliveries: 1, sent: 1, failed: 0, silenced: 0 });
    expect(sendTelegramAlert).toHaveBeenCalledTimes(1);
  });

  it('leaves rows inside their backoff window alone', async () => {
    const justNow = new Date().toISOString();
    routeQueries({
      failedJoin: [joinedRow({ id: 1, attempts: 2, updated_at: justNow })],
      channels: [TELEGRAM_CHANNEL],
      silences: [],
    });

    const summary = await retryDueFailedDeliveries();

    expect(summary).toEqual({ deliveries: 0, sent: 0, failed: 0, silenced: 0 });
    expect(sendTelegramAlert).not.toHaveBeenCalled();
  });

  it('scopes the sweep to rows under the attempt budget', async () => {
    routeQueries({ failedJoin: [] });
    await retryDueFailedDeliveries();
    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toContain(`d.attempts < ${BLAST_MAX_ATTEMPTS}`);
  });

  it('idles quietly when the deliveries table is missing', async () => {
    mockQuery.mockRejectedValue(Object.assign(new Error('relation does not exist'), { code: '42P01' }));
    const summary = await retryDueFailedDeliveries();
    expect(summary).toEqual({ deliveries: 0, sent: 0, failed: 0, silenced: 0 });
  });
});
