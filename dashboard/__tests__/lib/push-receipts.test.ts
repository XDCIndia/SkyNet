import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const listDueTickets = vi.fn();
const deletePushTickets = vi.fn();
const deletePushTokens = vi.fn();
vi.mock('@/lib/db/queries/push-devices', () => ({
  listDueTickets: (...a: unknown[]) => listDueTickets(...a),
  deletePushTickets: (...a: unknown[]) => deletePushTickets(...a),
  deletePushTokens: (...a: unknown[]) => deletePushTokens(...a),
}));

import { checkPushReceipts } from '@/lib/push-receipts';

const mockFetch = vi.fn();
global.fetch = mockFetch as unknown as typeof fetch;

describe('push receipts (#1161)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.EXPO_ACCESS_TOKEN = 'tok';
  });
  afterEach(() => {
    delete process.env.EXPO_ACCESS_TOKEN;
  });

  it('is a no-op without EXPO_ACCESS_TOKEN', async () => {
    delete process.env.EXPO_ACCESS_TOKEN;
    expect(await checkPushReceipts()).toEqual({ checked: 0, pruned: 0 });
    expect(listDueTickets).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('prunes DeviceNotRegistered devices and clears processed tickets', async () => {
    listDueTickets.mockResolvedValue([
      { ticketId: 'A', token: 'ExponentPushToken[a]' },
      { ticketId: 'B', token: 'ExponentPushToken[b]' },
      { ticketId: 'C', token: 'ExponentPushToken[c]' },
    ]);
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        data: {
          A: { status: 'ok' },
          B: { status: 'error', details: { error: 'DeviceNotRegistered' } },
          C: { status: 'error', message: 'quota', details: { error: 'MessageRateExceeded' } },
        },
      }),
    });
    expect(await checkPushReceipts()).toEqual({ checked: 3, pruned: 1 });
    const [url, opts] = mockFetch.mock.calls[0];
    expect(url).toBe('https://exp.host/--/api/v2/push/getReceipts');
    expect(JSON.parse(opts.body)).toEqual({ ids: ['A', 'B', 'C'] });
    expect(deletePushTokens).toHaveBeenCalledWith(['ExponentPushToken[b]']);
    expect(deletePushTickets).toHaveBeenCalledWith(['A', 'B', 'C']);
  });

  it('keeps tickets when Expo returns an HTTP error', async () => {
    listDueTickets.mockResolvedValue([{ ticketId: 'A', token: 't' }]);
    mockFetch.mockResolvedValue({ ok: false, status: 503 });
    expect(await checkPushReceipts()).toEqual({ checked: 0, pruned: 0 });
    expect(deletePushTickets).toHaveBeenCalledWith([]);
  });

  it('batches at most 1000 ids per request', async () => {
    listDueTickets.mockResolvedValue(Array.from({ length: 1001 }, (_, i) => ({ ticketId: `i${i}`, token: `t${i}` })));
    mockFetch.mockResolvedValue({ ok: true, json: async () => ({ data: {} }) });
    await checkPushReceipts();
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(mockFetch.mock.calls[0][1].body).ids).toHaveLength(1000);
  });
});
