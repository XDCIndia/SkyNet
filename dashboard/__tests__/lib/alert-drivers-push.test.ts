import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const listPushTokens = vi.fn();
const deletePushTokens = vi.fn();
const savePushTickets = vi.fn();
vi.mock('@/lib/db/queries/push-devices', () => ({
  listPushTokens: (...a: unknown[]) => listPushTokens(...a),
  deletePushTokens: (...a: unknown[]) => deletePushTokens(...a),
  savePushTickets: (...a: unknown[]) => savePushTickets(...a),
}));

import { sendPushAlert, deliverToOnCallChannel } from '@/lib/alert-drivers';

const mockFetch = vi.fn();
global.fetch = mockFetch as unknown as typeof fetch;

const payload = {
  severity: 'critical' as const,
  title: 'Node offline',
  message: 'No heartbeat',
  nodeName: 'n1',
  status: 'active',
};

describe('push driver (#1161)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    deletePushTokens.mockResolvedValue(undefined);
    savePushTickets.mockResolvedValue(undefined);
    process.env.EXPO_ACCESS_TOKEN = 'test-token';
  });
  afterEach(() => {
    delete process.env.EXPO_ACCESS_TOKEN;
  });

  it('is disabled without EXPO_ACCESS_TOKEN and never calls Expo', async () => {
    delete process.env.EXPO_ACCESS_TOKEN;
    expect(await sendPushAlert({}, payload)).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('returns false with no registered devices', async () => {
    listPushTokens.mockResolvedValue([]);
    expect(await sendPushAlert({}, payload)).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('posts one message per token with bearer auth', async () => {
    listPushTokens.mockResolvedValue(['ExponentPushToken[a]', 'ExponentPushToken[b]']);
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ data: [{ status: 'ok' }, { status: 'ok' }] }) });
    expect(await deliverToOnCallChannel('push', { owner: 'user:x' }, payload)).toBe(true);
    expect(listPushTokens).toHaveBeenCalledWith('user:x');
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe('https://exp.host/--/api/v2/push/send');
    expect(opts.headers.Authorization).toBe('Bearer test-token');
    const msgs = JSON.parse(opts.body);
    expect(msgs).toHaveLength(2);
    expect(msgs[0]).toMatchObject({ to: 'ExponentPushToken[a]', priority: 'high' });
    expect(msgs[0].title).toContain('CRITICAL');
  });

  it('prunes DeviceNotRegistered tokens but still succeeds on partial ok', async () => {
    listPushTokens.mockResolvedValue(['ExponentPushToken[a]', 'ExponentPushToken[dead]']);
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: [{ status: 'ok', id: 'T1' }, { status: 'error', details: { error: 'DeviceNotRegistered' } }],
      }),
    });
    expect(await sendPushAlert({}, payload)).toBe(true);
    expect(deletePushTokens).toHaveBeenCalledWith(['ExponentPushToken[dead]']);
    expect(savePushTickets).toHaveBeenCalledWith([{ ticketId: 'T1', token: 'ExponentPushToken[a]' }]);
  });

  it('returns false on HTTP failure and prunes nothing', async () => {
    listPushTokens.mockResolvedValue(['ExponentPushToken[a]']);
    mockFetch.mockResolvedValue({ ok: false, json: async () => ({}) });
    expect(await sendPushAlert({}, payload)).toBe(false);
    expect(deletePushTokens).toHaveBeenCalledWith([]);
  });

  it('batches in chunks of 100', async () => {
    listPushTokens.mockResolvedValue(Array.from({ length: 101 }, (_, i) => `ExponentPushToken[${i}]`));
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ data: [] }) });
    await sendPushAlert({}, payload);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});
