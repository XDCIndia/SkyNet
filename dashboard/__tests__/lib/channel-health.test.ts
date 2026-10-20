/** #1165 channel delivery health: counter reset, pause at N, notice goes elsewhere. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const q = {
  resetDeliveryHealth: vi.fn(),
  bumpDeliveryFailure: vi.fn(),
  listNoticeChannels: vi.fn(),
};
vi.mock('@/lib/db/queries/alert-channel-ops', () => ({
  resetDeliveryHealth: (...a: unknown[]) => q.resetDeliveryHealth(...a),
  bumpDeliveryFailure: (...a: unknown[]) => q.bumpDeliveryFailure(...a),
  listNoticeChannels: (...a: unknown[]) => q.listNoticeChannels(...a),
}));
const deliverToOnCallChannel = vi.fn();
vi.mock('@/lib/alert-drivers', () => ({
  deliverToOnCallChannel: (...a: unknown[]) => deliverToOnCallChannel(...a),
}));
const sendTelegramAlert = vi.fn();
const sendWebhookAlert = vi.fn();
vi.mock('@/lib/alert-delivery', () => ({
  sendTelegramAlert: (...a: unknown[]) => sendTelegramAlert(...a),
  sendWebhookAlert: (...a: unknown[]) => sendWebhookAlert(...a),
}));
const loggerError = vi.fn();
vi.mock('@/lib/logger', () => ({
  logger: { error: (...a: unknown[]) => loggerError(...a), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import { recordDelivery, getMaxChannelFailures } from '@/lib/channel-health';

describe('channel health (#1165)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.CHANNEL_MAX_FAILURES;
  });
  afterEach(() => {
    delete process.env.CHANNEL_MAX_FAILURES;
  });

  it('defaults to 10 and reads CHANNEL_MAX_FAILURES', () => {
    expect(getMaxChannelFailures()).toBe(10);
    process.env.CHANNEL_MAX_FAILURES = '3';
    expect(getMaxChannelFailures()).toBe(3);
    process.env.CHANNEL_MAX_FAILURES = 'junk';
    expect(getMaxChannelFailures()).toBe(10);
  });

  it('resets the counter on success', async () => {
    await recordDelivery('alert_channels', 'c1', true);
    expect(q.resetDeliveryHealth).toHaveBeenCalledWith('alert_channels', 'c1');
    expect(q.bumpDeliveryFailure).not.toHaveBeenCalled();
  });

  it('ignores channels without a row id (env fallback)', async () => {
    await recordDelivery('alert_channels', undefined, false, 'x');
    expect(q.bumpDeliveryFailure).not.toHaveBeenCalled();
  });

  it('counts a failure without pausing below N and sends no notice', async () => {
    q.bumpDeliveryFailure.mockResolvedValue({ consecutiveFailures: 4, newlyPaused: false, name: 'ops' });
    await recordDelivery('alert_channels', 'c1', false, 'HTTP 502');
    expect(q.bumpDeliveryFailure).toHaveBeenCalledWith('alert_channels', 'c1', 'HTTP 502', 10);
    expect(q.listNoticeChannels).not.toHaveBeenCalled();
  });

  it('pauses at N and notifies through OTHER channels only', async () => {
    process.env.CHANNEL_MAX_FAILURES = '3';
    q.bumpDeliveryFailure.mockResolvedValue({ consecutiveFailures: 3, newlyPaused: true, name: 'ops-webhook' });
    q.listNoticeChannels.mockResolvedValue([
      { id: 'c2', channel_type: 'telegram', config: { botToken: 't', chatId: '1' }, min_severity: null },
      { id: 'c3', channel_type: 'slack', config: { webhookUrl: 'https://x' }, min_severity: null },
    ]);
    sendTelegramAlert.mockResolvedValue(true);
    deliverToOnCallChannel.mockResolvedValue(true);

    await recordDelivery('alert_channels', 'c1', false, 'HTTP 502');

    expect(q.bumpDeliveryFailure).toHaveBeenCalledWith('alert_channels', 'c1', 'HTTP 502', 3);
    // the recipient query excludes the paused channel itself
    expect(q.listNoticeChannels).toHaveBeenCalledWith('c1');
    expect(sendTelegramAlert).toHaveBeenCalledTimes(1);
    expect(sendTelegramAlert.mock.calls[0]![2]).toContain('ops-webhook');
    expect(deliverToOnCallChannel).toHaveBeenCalledWith(
      'slack',
      { webhookUrl: 'https://x' },
      expect.objectContaining({ severity: 'critical', title: expect.stringContaining('ops-webhook') })
    );
  });

  it('logs an error when nobody else can be told', async () => {
    q.bumpDeliveryFailure.mockResolvedValue({ consecutiveFailures: 10, newlyPaused: true, name: 'only' });
    q.listNoticeChannels.mockResolvedValue([]);
    await recordDelivery('alert_channels', 'c1', false, 'boom');
    expect(loggerError).toHaveBeenCalledWith(expect.stringContaining('NO other channel'));
  });

  it('event subscriptions: the notice does not exclude any channel', async () => {
    q.bumpDeliveryFailure.mockResolvedValue({ consecutiveFailures: 10, newlyPaused: true, name: 'sub' });
    q.listNoticeChannels.mockResolvedValue([]);
    await recordDelivery('event_subscriptions', 's1', false, 'boom');
    expect(q.listNoticeChannels).toHaveBeenCalledWith(null);
  });

  it('never throws when the database is unavailable', async () => {
    q.bumpDeliveryFailure.mockRejectedValue(new Error('column "paused_at" does not exist'));
    await expect(recordDelivery('alert_channels', 'c1', false, 'x')).resolves.toBeUndefined();
  });
});
