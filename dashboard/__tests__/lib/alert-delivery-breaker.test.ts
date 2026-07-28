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
    getTelegramBreaker().forceClose();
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
    expect(getTelegramBreaker().getState()).toBe(CircuitState.OPEN);
  });

  it('degrades gracefully once OPEN: never throws, never skips recording, no wasted network call', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 502 });
    for (let i = 0; i < 5; i++) {
      mockQuery
        .mockRejectedValueOnce(new Error('no alert_channels table'))
        .mockResolvedValueOnce({ rows: [] });
      await deliverAlert(mockIncident, mockNode);
    }
    expect(getTelegramBreaker().getState()).toBe(CircuitState.OPEN);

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
    expect(getTelegramBreaker().getState()).toBe(CircuitState.OPEN);

    mockFetch.mockClear();
    vi.advanceTimersByTime(60_001);

    mockFetch.mockResolvedValueOnce({ ok: true });
    mockQuery
      .mockRejectedValueOnce(new Error('no alert_channels table'))
      .mockResolvedValueOnce({ rows: [] });

    const result = await deliverAlert(mockIncident, mockNode);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(result.success).toBe(true);
    expect(getTelegramBreaker().getState()).toBe(CircuitState.CLOSED);
  });
});
