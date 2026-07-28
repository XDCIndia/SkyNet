/**
 * #810 — circuit breaker coverage for lib/notifications.ts's Telegram and
 * SMTP senders. Isolated into its own file (separate module registry from
 * notifications.test.ts) so the shared 'telegram'/'smtp' breaker singletons
 * start CLOSED with a clean failure count for every test here.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { sendTelegramAlert, sendEmailAlert, sendAlert } from '@/lib/notifications';
import { CircuitState } from '@/lib/circuit-breaker';
import { getTelegramBreaker, getSmtpBreaker } from '@/lib/outbound-breakers';

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const sendMailMock = vi.fn();
vi.mock('nodemailer', () => ({
  default: {
    createTransport: vi.fn(() => ({ sendMail: sendMailMock })),
  },
}));

const mockFetch = vi.fn();
global.fetch = mockFetch;

describe('lib/notifications.ts — Telegram circuit breaker (#810)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-28T00:00:00.000Z'));
    vi.clearAllMocks();
    process.env.TELEGRAM_BOT_TOKEN = 'test-token';
    process.env.TELEGRAM_CHAT_ID = 'test-chat';
    // Full isolation from any other suite that touched the shared breaker.
    getTelegramBreaker('t', 'c').forceClose();
  });

  afterEach(() => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_CHAT_ID;
    vi.useRealTimers();
  });

  it('opens after 5 consecutive failures and stops calling fetch', async () => {
    mockFetch.mockResolvedValue({ ok: false, text: async () => 'Bad Gateway' });

    for (let i = 0; i < 5; i++) {
      await expect(sendTelegramAlert('t', 'c', 'msg')).rejects.toThrow();
    }
    expect(mockFetch).toHaveBeenCalledTimes(5);
    expect(getTelegramBreaker('t', 'c').getState()).toBe(CircuitState.OPEN);

    // 6th call short-circuits — no network call, no 10s wait.
    mockFetch.mockClear();
    await expect(sendTelegramAlert('t', 'c', 'msg')).rejects.toThrow(/circuit breaker|OPEN/i);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('never silently drops an alert: sendAlert() records the failure when the breaker is OPEN', async () => {
    mockFetch.mockResolvedValue({ ok: false, text: async () => 'Bad Gateway' });
    for (let i = 0; i < 5; i++) {
      await expect(sendTelegramAlert('t', 'c', 'msg')).rejects.toThrow();
    }
    expect(getTelegramBreaker('t', 'c').getState()).toBe(CircuitState.OPEN);

    const incident = {
      id: 1,
      node_id: 'node-1',
      type: 'sync_stall',
      severity: 'critical' as const,
      title: 'Block sync stalled',
      description: null,
      suggested_fix: null,
      status: 'active' as const,
      detected_at: new Date(),
      resolved_at: null,
      auto_detected: true,
    };

    const results = await sendAlert(incident, [{ type: 'telegram' as const }]);
    // Never throws, never silently omits the channel — it's recorded as a
    // failed delivery attempt.
    expect(results).toHaveLength(1);
    expect(results[0]?.channel).toBe('telegram');
    expect(results[0]?.success).toBe(false);
    expect(results[0]?.error).toBeTruthy();
  });

  it('HALF_OPEN: after resetTimeoutMs elapses, the next call is retried against the real endpoint', async () => {
    mockFetch.mockResolvedValue({ ok: false, text: async () => 'Bad Gateway' });
    for (let i = 0; i < 5; i++) {
      await expect(sendTelegramAlert('t', 'c', 'msg')).rejects.toThrow();
    }
    expect(getTelegramBreaker('t', 'c').getState()).toBe(CircuitState.OPEN);

    mockFetch.mockClear();
    vi.advanceTimersByTime(60_001); // resetTimeoutMs from lib/outbound-breakers.ts

    // Endpoint recovered.
    mockFetch.mockResolvedValueOnce({ ok: true });
    await sendTelegramAlert('t', 'c', 'recovered');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(getTelegramBreaker('t', 'c').getState()).toBe(CircuitState.CLOSED);
  });
});

describe('lib/notifications.ts — SMTP circuit breaker (#810)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-28T00:00:00.000Z'));
    vi.clearAllMocks();
    process.env.SMTP_HOST = 'smtp.example.com';
    process.env.SMTP_USER = 'user';
    process.env.SMTP_PASS = 'pass';
    getSmtpBreaker('smtp.example.com', 'user', 'ops@example.com').forceClose();
  });

  afterEach(() => {
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    vi.useRealTimers();
  });

  it('opens after 5 consecutive failures and stops calling sendMail', async () => {
    sendMailMock.mockRejectedValue(new Error('Connection timeout'));

    for (let i = 0; i < 5; i++) {
      await expect(sendEmailAlert('ops@example.com', 'Alert', 'body')).rejects.toThrow();
    }
    expect(sendMailMock).toHaveBeenCalledTimes(5);
    expect(getSmtpBreaker('smtp.example.com', 'user', 'ops@example.com').getState()).toBe(CircuitState.OPEN);

    sendMailMock.mockClear();
    await expect(sendEmailAlert('ops@example.com', 'Alert', 'body')).rejects.toThrow(/circuit breaker|OPEN/i);
    expect(sendMailMock).not.toHaveBeenCalled();
  });

  it('never silently drops an alert: sendAlert() records the SMTP failure when the breaker is OPEN', async () => {
    sendMailMock.mockRejectedValue(new Error('Connection timeout'));
    for (let i = 0; i < 5; i++) {
      await expect(sendEmailAlert('ops@example.com', 'Alert', 'body')).rejects.toThrow();
    }
    expect(getSmtpBreaker('smtp.example.com', 'user', 'ops@example.com').getState()).toBe(CircuitState.OPEN);

    const incident = {
      id: 2,
      node_id: 'node-2',
      type: 'disk_pressure',
      severity: 'warning' as const,
      title: 'Disk usage high',
      description: null,
      suggested_fix: null,
      status: 'active' as const,
      detected_at: new Date(),
      resolved_at: null,
      auto_detected: true,
    };

    const results = await sendAlert(incident, [{ type: 'email' as const, email: 'ops@example.com' }]);
    expect(results).toHaveLength(1);
    expect(results[0]?.channel).toBe('email');
    expect(results[0]?.success).toBe(false);
    expect(results[0]?.error).toBeTruthy();
  });

  it('HALF_OPEN: after resetTimeoutMs elapses, the next send is retried against the real server', async () => {
    sendMailMock.mockRejectedValue(new Error('Connection timeout'));
    for (let i = 0; i < 5; i++) {
      await expect(sendEmailAlert('ops@example.com', 'Alert', 'body')).rejects.toThrow();
    }
    expect(getSmtpBreaker('smtp.example.com', 'user', 'ops@example.com').getState()).toBe(CircuitState.OPEN);

    sendMailMock.mockClear();
    vi.advanceTimersByTime(60_001);

    sendMailMock.mockResolvedValueOnce({ messageId: 'ok' });
    await sendEmailAlert('ops@example.com', 'Alert', 'recovered');
    expect(sendMailMock).toHaveBeenCalledTimes(1);
    expect(getSmtpBreaker('smtp.example.com', 'user', 'ops@example.com').getState()).toBe(CircuitState.CLOSED);
  });
});
