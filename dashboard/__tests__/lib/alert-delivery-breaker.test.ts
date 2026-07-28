/**
 * #810 — circuit breaker coverage for lib/alert-delivery.ts's Telegram
 * sender, the path actually invoked by the production alert engine
 * (lib/alert-engine.ts's deliverFiring() -> deliverAlert()).
 *
 * The key acceptance requirement from #810: a tripped breaker must degrade
 * gracefully — an alert that cannot be delivered is still recorded (never
 * silently dropped), and the failure is logged loudly.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { deliverAlert } from '@/lib/alert-delivery';
import { mockQuery } from '@/lib/test-utils';
import { CircuitState } from '@/lib/circuit-breaker';
import { getTelegramBreaker } from '@/lib/outbound-breakers';

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('@/lib/event-subscriptions', () => ({
  publishEvent: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/webhook-queue', () => ({
  enqueueWebhookDelivery: vi.fn().mockResolvedValue(null),
  processDeliveryById: vi.fn(),
  signWebhookPayload: vi.fn(),
  WEBHOOK_SIGNATURE_HEADER: 'X-SkyNet-Signature',
}));

const mockFetch = vi.fn();
global.fetch = mockFetch;

const mockIncident = {
  id: 1,
  node_id: '550e8400-e29b-41d4-a716-446655440000',
  type: 'sync_stall',
  severity: 'critical' as const,
  title: 'Block sync stalled',
  description: 'Block height unchanged for 5+ minutes',
  detected_at: new Date().toISOString(),
  status: 'active',
};

const mockNode = {
  id: '550e8400-e29b-41d4-a716-446655440000',
  name: 'test-node-1',
  ipv4: '1.2.3.4',
  role: 'masternode',
};

describe('lib/alert-delivery.ts — Telegram circuit breaker (#810)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-28T00:00:00.000Z'));
    vi.clearAllMocks();
    process.env.TELEGRAM_BOT_TOKEN = 'test-bot-token';
    process.env.TELEGRAM_CHAT_ID = '-100123456';
    getTelegramBreaker('test-bot-token', '-100123456').forceClose();
  });

  afterEach(() => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
    vi.useRealTimers();
  });

  it('opens after 5 consecutive Telegram failures across alerts', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 502 });

    for (let i = 0; i < 5; i++) {
      mockQuery
        .mockRejectedValueOnce(new Error('no alert_channels table')) // loadAlertChannels falls back to env
        .mockResolvedValueOnce({ rows: [] }); // logAlertHistory insert
      await deliverAlert(mockIncident, mockNode);
    }

    expect(mockFetch).toHaveBeenCalledTimes(5);
    expect(getTelegramBreaker('test-bot-token', '-100123456').getState()).toBe(CircuitState.OPEN);
  });

  it('degrades gracefully once OPEN: never throws, never skips recording, no wasted network call', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 502 });
    for (let i = 0; i < 5; i++) {
      mockQuery
        .mockRejectedValueOnce(new Error('no alert_channels table'))
        .mockResolvedValueOnce({ rows: [] });
      await deliverAlert(mockIncident, mockNode);
    }
    expect(getTelegramBreaker('test-bot-token', '-100123456').getState()).toBe(CircuitState.OPEN);

    mockFetch.mockClear();
    mockQuery
      .mockRejectedValueOnce(new Error('no alert_channels table'))
      .mockResolvedValueOnce({ rows: [] });

    // Must not throw even though the breaker is OPEN.
    const result = await deliverAlert(mockIncident, mockNode);

    // The whole point of the breaker: no wasted 10s-timeout network attempt.
    expect(mockFetch).not.toHaveBeenCalled();
    // But the alert delivery outcome is still recorded — never silently
    // dropped — via the alert_history INSERT (last mockQuery call).
    expect(result.success).toBe(false);
    expect(result.channelsAttempted).toBe(1);
    expect(result.channelsSucceeded).toBe(0);
    const historyInsertCall = mockQuery.mock.calls.find((c) =>
      String(c[0]).includes('INSERT INTO skynet.alert_history')
    );
    expect(historyInsertCall).toBeDefined();
    expect(historyInsertCall![1]).toEqual(
      expect.arrayContaining([mockIncident.id, mockIncident.node_id, ['telegram']])
    );
  });

  it('HALF_OPEN: after resetTimeoutMs elapses, delivery is retried against the real API', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 502 });
    for (let i = 0; i < 5; i++) {
      mockQuery
        .mockRejectedValueOnce(new Error('no alert_channels table'))
        .mockResolvedValueOnce({ rows: [] });
      await deliverAlert(mockIncident, mockNode);
    }
    expect(getTelegramBreaker('test-bot-token', '-100123456').getState()).toBe(CircuitState.OPEN);

    mockFetch.mockClear();
    vi.advanceTimersByTime(60_001);

    mockFetch.mockResolvedValueOnce({ ok: true });
    mockQuery
      .mockRejectedValueOnce(new Error('no alert_channels table'))
      .mockResolvedValueOnce({ rows: [] });

    const result = await deliverAlert(mockIncident, mockNode);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    expect(getTelegramBreaker('test-bot-token', '-100123456').getState()).toBe(CircuitState.CLOSED);
  });

  it('a 403 (bot removed from the group) never opens the breaker, no matter how many times it recurs', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 403 });

    // Far more than failureThreshold (5) — a permanent per-destination 4xx
    // must never trip the breaker (#defect2).
    for (let i = 0; i < 10; i++) {
      mockQuery
        .mockRejectedValueOnce(new Error('no alert_channels table'))
        .mockResolvedValueOnce({ rows: [] });
      const result = await deliverAlert(mockIncident, mockNode);
      expect(result.success).toBe(false); // still a failed delivery — 403 is real, just not a breaker trip
    }

    expect(mockFetch).toHaveBeenCalledTimes(10); // never short-circuited
    expect(getTelegramBreaker('test-bot-token', '-100123456').getState()).toBe(CircuitState.CLOSED);
  });

  it('a 429 (rate limited) never opens the breaker', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 429 });

    for (let i = 0; i < 10; i++) {
      mockQuery
        .mockRejectedValueOnce(new Error('no alert_channels table'))
        .mockResolvedValueOnce({ rows: [] });
      await deliverAlert(mockIncident, mockNode);
    }

    expect(mockFetch).toHaveBeenCalledTimes(10);
    expect(getTelegramBreaker('test-bot-token', '-100123456').getState()).toBe(CircuitState.CLOSED);
  });
});

describe('lib/alert-delivery.ts — one dead channel never mutes a healthy one (#defect2)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-28T00:00:00.000Z'));
    vi.clearAllMocks();
    getTelegramBreaker('shared-bot-token', 'dead-chat').forceClose();
    getTelegramBreaker('shared-bot-token', 'healthy-chat').forceClose();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('a dead channel accumulating 403s past the old shared threshold does not suppress a healthy channel loaded alongside it', async () => {
    // Two alert_channels rows sharing one bot token — exactly the production
    // topology described in the incident: one dead group, one healthy
    // on-call chat, same bot. The dead channel sorts FIRST (table order),
    // which is what made the old single global 'telegram' breaker's one
    // half-open probe always land on it and never recover.
    const channelRows = {
      rows: [
        { id: 'chan-dead', channel_type: 'telegram', config: { botToken: 'shared-bot-token', chatId: 'dead-chat' } },
        { id: 'chan-healthy', channel_type: 'telegram', config: { botToken: 'shared-bot-token', chatId: 'healthy-chat' } },
      ],
    };

    mockQuery.mockImplementation((sql: string) => {
      if (String(sql).includes('FROM skynet.alert_channels')) return Promise.resolve(channelRows);
      return Promise.resolve({ rows: [] }); // logAlertHistory inserts
    });

    mockFetch.mockImplementation((_url: string, opts: any) => {
      const body = JSON.parse(opts.body);
      if (body.chat_id === 'dead-chat') return Promise.resolve({ ok: false, status: 403 });
      return Promise.resolve({ ok: true });
    });

    // Run far more deliveries than the old shared failureThreshold (5).
    for (let i = 0; i < 8; i++) {
      const result = await deliverAlert(mockIncident, mockNode);
      // The healthy channel keeps succeeding on every single iteration —
      // the dead channel's repeated 403s never suppress it.
      expect(result.channelsAttempted).toBe(2);
      expect(result.channelsSucceeded).toBe(1);
    }

    // The dead channel's own breaker never trips (403 is not counted); the
    // healthy channel's breaker was never even at risk.
    expect(getTelegramBreaker('shared-bot-token', 'dead-chat').getState()).toBe(CircuitState.CLOSED);
    expect(getTelegramBreaker('shared-bot-token', 'healthy-chat').getState()).toBe(CircuitState.CLOSED);
  });
});
