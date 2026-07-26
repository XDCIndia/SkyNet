/**
 * Tests for issue #642 — status page subscriber notifications.
 *
 * Covers token generation/hashing, target validation (incl. the #548 SSRF
 * screen for webhook URLs), the subscribe → verify → unsubscribe lifecycle
 * (DB via the global @/lib/db mock), the pending-row expiry sweep, the
 * transition payload builders, and the fan-out through the alert delivery
 * layer (mocked) including dead-endpoint auto-unsubscribe.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mockQuery } from '@/lib/test-utils';
import {
  SUBSCRIBER_TOKEN_REGEX,
  MAX_DELIVERY_FAILURES,
  generateSubscriberToken,
  hashSubscriberToken,
  isValidSubscriberTokenFormat,
  validateSubscriberTarget,
  createStatusSubscriber,
  verifyStatusSubscriber,
  unsubscribeStatusSubscriber,
  purgeExpiredStatusSubscribers,
  buildStatusTransitionPayload,
  notifyStatusTransition,
  type StatusSubscriberRow,
} from '@/lib/status-subscribers';
import type { StatusPagePayload } from '@/lib/status-page';

// Delivery layer is mocked: no network, and we can assert fan-out.
const { mockSendWebhookAlertDurable, mockSendTelegramAlert } = vi.hoisted(() => ({
  mockSendWebhookAlertDurable: vi.fn(),
  mockSendTelegramAlert: vi.fn(),
}));
vi.mock('@/lib/alert-delivery', () => ({
  sendWebhookAlertDurable: mockSendWebhookAlertDurable,
  sendTelegramAlert: mockSendTelegramAlert,
}));

function subscriberRow(overrides: Partial<StatusSubscriberRow> = {}): StatusSubscriberRow {
  return {
    id: 'sub-1',
    channel: 'webhook',
    target: 'https://hooks.example.com/xdc-status',
    status: 'pending',
    verified_at: null,
    unsubscribed_at: null,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    failure_count: 0,
    last_notified_at: null,
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

function statusPayload(overall: StatusPagePayload['overall']): StatusPagePayload {
  return {
    generatedAt: new Date().toISOString(),
    overall,
    networks: [
      {
        network: 'mainnet',
        chainId: 50,
        name: 'XDC Mainnet',
        status: 'partial_outage',
        components: [],
      },
    ],
    platform: { status: 'operational', components: [] },
  };
}

beforeEach(() => {
  mockQuery.mockReset();
  mockSendWebhookAlertDurable.mockReset();
  mockSendTelegramAlert.mockReset();
});

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

describe('subscriber tokens', () => {
  it('generates 192-bit base64url tokens in the share-link format', () => {
    const token = generateSubscriberToken();
    expect(token).toMatch(SUBSCRIBER_TOKEN_REGEX);
    expect(generateSubscriberToken()).not.toBe(token);
  });

  it('hashes deterministically (and differently per token)', () => {
    const token = generateSubscriberToken();
    expect(hashSubscriberToken(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashSubscriberToken(token)).toBe(hashSubscriberToken(token));
    expect(hashSubscriberToken(token)).not.toBe(hashSubscriberToken(generateSubscriberToken()));
  });

  it('format-gates tokens before any DB work', () => {
    expect(isValidSubscriberTokenFormat('a'.repeat(32))).toBe(true);
    expect(isValidSubscriberTokenFormat('short')).toBe(false);
    expect(isValidSubscriberTokenFormat(`' OR 1=1 --${'a'.repeat(32)}`)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Target validation
// ---------------------------------------------------------------------------

describe('validateSubscriberTarget', () => {
  it('rejects unknown channels', () => {
    expect(validateSubscriberTarget('email', 'ops@example.com')).toMatch(/channel must be one of/);
  });

  it('accepts a well-formed https webhook URL', () => {
    expect(validateSubscriberTarget('webhook', 'https://hooks.example.com/xdc')).toBeNull();
  });

  it('rejects non-URL webhook targets', () => {
    expect(validateSubscriberTarget('webhook', 'not a url')).toMatch(/not valid/);
  });

  it('rejects webhook URLs with embedded credentials', () => {
    expect(validateSubscriberTarget('webhook', 'https://user:pass@hooks.example.com/x')).toMatch(
      /credentials/,
    );
  });

  it('rejects SSRF webhook targets (loopback / RFC1918)', () => {
    expect(validateSubscriberTarget('webhook', 'https://127.0.0.1/hook')).toBeTruthy();
    expect(validateSubscriberTarget('webhook', 'https://169.254.169.254/latest')).toBeTruthy();
    expect(validateSubscriberTarget('webhook', 'https://192.168.1.10/hook')).toBeTruthy();
  });

  it('accepts numeric telegram chat ids (negative for groups)', () => {
    expect(validateSubscriberTarget('telegram', '123456789')).toBeNull();
    expect(validateSubscriberTarget('telegram', '-1001234567890')).toBeNull();
  });

  it('rejects non-numeric telegram targets', () => {
    expect(validateSubscriberTarget('telegram', '@somechannel')).toMatch(/chat id/);
  });
});

// ---------------------------------------------------------------------------
// Subscribe / verify / unsubscribe lifecycle
// ---------------------------------------------------------------------------

describe('createStatusSubscriber', () => {
  it('inserts a pending row with hashed tokens and returns the raw tokens once', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 'sub-1' }] });

    const created = await createStatusSubscriber('webhook', 'https://hooks.example.com/x');

    expect(created.id).toBe('sub-1');
    expect(created.verificationToken).toMatch(SUBSCRIBER_TOKEN_REGEX);
    expect(created.unsubscribeToken).toMatch(SUBSCRIBER_TOKEN_REGEX);
    expect(created.verificationToken).not.toBe(created.unsubscribeToken);
    expect(created.expiresAt.getTime()).toBeGreaterThan(Date.now());

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO skynet\.status_subscribers/);
    expect(sql).toMatch(/ON CONFLICT \(channel, target\) DO UPDATE/);
    // Raw tokens are never sent to the DB — only their hashes.
    expect(params).not.toContain(created.verificationToken);
    expect(params).not.toContain(created.unsubscribeToken);
    expect(params).toContain(hashSubscriberToken(created.verificationToken));
    expect(params).toContain(hashSubscriberToken(created.unsubscribeToken));
  });

  it('rejects invalid targets before touching the DB', async () => {
    await expect(createStatusSubscriber('webhook', 'https://127.0.0.1/x')).rejects.toThrow();
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('verifyStatusSubscriber', () => {
  it('rejects malformed tokens without a DB query', async () => {
    expect(await verifyStatusSubscriber('nope')).toBe('invalid');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns invalid for unknown tokens', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await verifyStatusSubscriber(generateSubscriberToken())).toBe('invalid');
  });

  it('is a no-op for already-verified subscribers', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [subscriberRow({ status: 'active' })] });
    expect(await verifyStatusSubscriber(generateSubscriberToken())).toBe('already_verified');
    expect(mockQuery).toHaveBeenCalledTimes(1); // no UPDATE
  });

  it('rejects tokens of unsubscribed rows', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [subscriberRow({ status: 'unsubscribed' })] });
    expect(await verifyStatusSubscriber(generateSubscriberToken())).toBe('invalid');
  });

  it('expires pending rows past their verification window', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [subscriberRow({ expires_at: new Date(Date.now() - 60_000).toISOString() })],
    });
    expect(await verifyStatusSubscriber(generateSubscriberToken())).toBe('expired');
  });

  it('activates a pending subscriber and records verified_at', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [subscriberRow()] })
      .mockResolvedValueOnce({ rows: [] });

    expect(await verifyStatusSubscriber(generateSubscriberToken())).toBe('verified');
    const [sql, params] = mockQuery.mock.calls[1];
    expect(sql).toMatch(/SET status = 'active', verified_at = NOW\(\)/);
    expect(params).toEqual(['sub-1']);
  });
});

describe('unsubscribeStatusSubscriber', () => {
  it('rejects malformed tokens without a DB query', async () => {
    expect(await unsubscribeStatusSubscriber('nope')).toBe('invalid');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns invalid for unknown tokens', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await unsubscribeStatusSubscriber(generateSubscriberToken())).toBe('invalid');
  });

  it('is idempotent for already-unsubscribed rows', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 'sub-1', status: 'unsubscribed' }] });
    expect(await unsubscribeStatusSubscriber(generateSubscriberToken())).toBe('already_unsubscribed');
    expect(mockQuery).toHaveBeenCalledTimes(1); // no UPDATE
  });

  it('marks active rows unsubscribed', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'sub-1', status: 'active' }] })
      .mockResolvedValueOnce({ rows: [] });

    expect(await unsubscribeStatusSubscriber(generateSubscriberToken())).toBe('unsubscribed');
    const [sql] = mockQuery.mock.calls[1];
    expect(sql).toMatch(/SET status = 'unsubscribed', unsubscribed_at = NOW\(\)/);
  });
});

// ---------------------------------------------------------------------------
// Expiry sweep
// ---------------------------------------------------------------------------

describe('purgeExpiredStatusSubscribers', () => {
  it('deletes stale pending rows and reports the count', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [], rowCount: 3 });
    expect(await purgeExpiredStatusSubscribers()).toBe(3);
    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toMatch(/DELETE FROM skynet\.status_subscribers/);
    expect(sql).toMatch(/status = 'pending' AND expires_at < NOW\(\)/);
  });

  it('tolerates the table not existing yet (pre-migration)', async () => {
    mockQuery.mockRejectedValueOnce(new Error('relation "skynet.status_subscribers" does not exist'));
    expect(await purgeExpiredStatusSubscribers()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Notification fan-out
// ---------------------------------------------------------------------------

describe('buildStatusTransitionPayload', () => {
  it('summarises the transition without internal detail', () => {
    const payload = buildStatusTransitionPayload('operational', statusPayload('partial_outage'));
    expect(payload).toMatchObject({
      type: 'status_transition',
      previous: 'operational',
      current: 'partial_outage',
      platform_status: 'operational',
    });
    expect(payload.networks).toEqual([{ network: 'mainnet', status: 'partial_outage' }]);
  });
});

describe('notifyStatusTransition', () => {
  it('does nothing when there are no active subscribers', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const result = await notifyStatusTransition('operational', statusPayload('major_outage'));
    expect(result).toEqual({ attempted: 0, succeeded: 0 });
    expect(mockSendWebhookAlertDurable).not.toHaveBeenCalled();
  });

  it('tolerates a missing subscribers table (pre-migration)', async () => {
    mockQuery.mockRejectedValueOnce(new Error('relation "skynet.status_subscribers" does not exist'));
    const result = await notifyStatusTransition('operational', statusPayload('major_outage'));
    expect(result).toEqual({ attempted: 0, succeeded: 0 });
  });

  it('delivers webhooks through the durable alert delivery layer', async () => {
    const sub = subscriberRow({ status: 'active' });
    mockQuery.mockResolvedValueOnce({ rows: [sub] }); // list active
    mockSendWebhookAlertDurable.mockResolvedValueOnce(true);
    mockQuery.mockResolvedValueOnce({ rows: [] }); // outcome update

    const result = await notifyStatusTransition('operational', statusPayload('partial_outage'));

    expect(result).toEqual({ attempted: 1, succeeded: 1 });
    expect(mockSendWebhookAlertDurable).toHaveBeenCalledWith(
      sub.target,
      expect.objectContaining({ type: 'status_transition', current: 'partial_outage' }),
    );
    // Success resets the failure counter and stamps last_notified_at.
    const [sql] = mockQuery.mock.calls[1];
    expect(sql).toMatch(/last_notified_at = NOW\(\), failure_count = 0/);
  });

  it('increments failure_count on failed delivery and auto-unsubscribes at the limit', async () => {
    const sub = subscriberRow({ status: 'active' });
    mockQuery.mockResolvedValueOnce({ rows: [sub] });
    mockSendWebhookAlertDurable.mockResolvedValueOnce(false);
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const result = await notifyStatusTransition('operational', statusPayload('major_outage'));

    expect(result).toEqual({ attempted: 1, succeeded: 0 });
    const [sql, params] = mockQuery.mock.calls[1];
    expect(sql).toMatch(/failure_count = failure_count \+ 1/);
    expect(sql).toMatch(/THEN 'unsubscribed'/);
    expect(params).toEqual([sub.id, MAX_DELIVERY_FAILURES]);
  });

  it('delivers telegram messages when a bot token is configured', async () => {
    process.env.TELEGRAM_BOT_TOKEN = 'test-bot-token';
    try {
      const sub = subscriberRow({ status: 'active', channel: 'telegram', target: '-100123' });
      mockQuery.mockResolvedValueOnce({ rows: [sub] });
      mockSendTelegramAlert.mockResolvedValueOnce(true);
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const result = await notifyStatusTransition('degraded_performance', statusPayload('operational'));

      expect(result).toEqual({ attempted: 1, succeeded: 1 });
      const [token, chatId, message] = mockSendTelegramAlert.mock.calls[0];
      expect(token).toBe('test-bot-token');
      expect(chatId).toBe('-100123');
      expect(message).toContain('OPERATIONAL');
    } finally {
      delete process.env.TELEGRAM_BOT_TOKEN;
    }
  });
});
