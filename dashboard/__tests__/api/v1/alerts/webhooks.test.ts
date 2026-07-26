import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/alerts/webhooks/deliveries/route';
import { POST as REPLAY } from '@/app/api/v1/alerts/webhooks/deliveries/[id]/replay/route';
import { POST as TEST_WEBHOOK } from '@/app/api/v1/alerts/webhooks/test/route';
import {
  createMockRequest,
  createAuthenticatedRequest,
  mockQuery,
} from '@/lib/test-utils';

// Mock global fetch (outbound webhook attempts)
const mockFetch = vi.fn();
global.fetch = mockFetch;

const deliveryRow = {
  id: '11111111-2222-3333-4444-555555555555',
  channelId: 'ch-1',
  channelName: 'ops-webhook',
  url: 'https://hooks.example.com/secret-path?token=abc',
  payload: '{"event":"incident"}',
  signed: true,
  status: 'failed',
  attempts: 8,
  maxAttempts: 8,
  nextAttemptAt: new Date().toISOString(),
  lastAttemptAt: new Date().toISOString(),
  responseStatus: 500,
  error: null,
  durationMs: 120,
  createdAt: new Date().toISOString(),
  deliveredAt: null,
};

const replayContext = (id: string) => ({ params: Promise.resolve({ id }) });

describe('GET /api/v1/alerts/webhooks/deliveries (#727)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns 401 without an Authorization header', async () => {
    const res = await GET(createMockRequest('GET', '/api/v1/alerts/webhooks/deliveries'), {} as never);
    expect(res.status).toBe(401);
  });

  it('returns the delivery log with URLs reduced to host', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [deliveryRow] })
      .mockResolvedValueOnce({ rows: [{ total: 1 }] });

    const res = await GET(
      createAuthenticatedRequest('GET', '/api/v1/alerts/webhooks/deliveries?status=failed'),
      {} as never
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.data).toHaveLength(1);
    expect(json.data[0].urlHost).toBe('hooks.example.com');
    expect(json.data[0].url).toBeUndefined();
    expect(json.data[0].payload).toEqual({ event: 'incident' });
    expect(json.meta.total).toBe(1);
    // status filter reached the SQL
    expect(mockQuery.mock.calls[0][0]).toContain('d.status = $1');
  });
});

describe('POST /api/v1/alerts/webhooks/deliveries/:id/replay (#727)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns 401 without auth', async () => {
    const res = await REPLAY(
      createMockRequest('POST', '/api/v1/alerts/webhooks/deliveries/x/replay'),
      replayContext('x')
    );
    expect(res.status).toBe(401);
  });

  it('returns 404 for an unknown delivery id', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }); // replay reset → no row

    const res = await REPLAY(
      createAuthenticatedRequest('POST', '/api/v1/alerts/webhooks/deliveries/x/replay'),
      replayContext('x')
    );
    expect(res.status).toBe(404);
  });

  it('resets the row and re-attempts delivery immediately', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 'd-1' }] }) // replay reset
      .mockResolvedValueOnce({
        rows: [{
          ...deliveryRow,
          payload: '{"event":"incident"}',
          signature: 'sha256=abc',
          attempts: 1,
          max_attempts: 8,
        }],
      }) // claim
      .mockResolvedValueOnce({ rows: [] }); // outcome update
    mockFetch.mockResolvedValueOnce({ status: 200, text: async () => 'ok' });

    const res = await REPLAY(
      createAuthenticatedRequest('POST', '/api/v1/alerts/webhooks/deliveries/d-1/replay'),
      replayContext('d-1')
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data).toEqual({ deliveryId: 'd-1', replayed: true, outcome: 'delivered' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    // Reset SQL wipes previous response bookkeeping
    expect(mockQuery.mock.calls[0][0]).toContain("SET status = 'pending', attempts = 0");
  });
});

describe('POST /api/v1/alerts/webhooks/test (#727)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns 401 without auth', async () => {
    const res = await TEST_WEBHOOK(
      createMockRequest('POST', '/api/v1/alerts/webhooks/test', { body: { url: 'https://x.example.com' } }),
      {} as never
    );
    expect(res.status).toBe(401);
  });

  it('rejects ad-hoc URLs targeting private hosts (SSRF guard, #460)', async () => {
    const res = await TEST_WEBHOOK(
      createAuthenticatedRequest('POST', '/api/v1/alerts/webhooks/test', {
        body: { url: 'http://127.0.0.1:8500/internal' },
      }),
      {} as never
    );
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns 404 for a non-webhook channel', async () => {
    mockQuery.mockResolvedValueOnce(null); // channel lookup

    const res = await TEST_WEBHOOK(
      createAuthenticatedRequest('POST', '/api/v1/alerts/webhooks/test', {
        body: { channelId: '11111111-2222-3333-4444-555555555555' },
      }),
      {} as never
    );
    expect(res.status).toBe(404);
  });

  it('sends a signed test payload through the durable path for a saved channel', async () => {
    mockQuery
      .mockResolvedValueOnce({
        id: 'ch-1',
        channel_type: 'webhook',
        config: { url: 'https://hooks.example.com/alert', secret: 's3cret' },
      }) // queryOne channel
      .mockResolvedValueOnce({ rows: [{ id: 'd-9' }] }) // enqueue
      .mockResolvedValueOnce({
        rows: [{
          id: 'd-9',
          channel_id: 'ch-1',
          url: 'https://hooks.example.com/alert',
          payload: '{"event":"test_webhook"}',
          signature: 'sha256=sig',
          status: 'pending',
          attempts: 1,
          max_attempts: 8,
        }],
      }) // claim
      .mockResolvedValueOnce({ rows: [] }); // outcome
    mockFetch.mockResolvedValueOnce({ status: 200, text: async () => 'ok' });

    const res = await TEST_WEBHOOK(
      createAuthenticatedRequest('POST', '/api/v1/alerts/webhooks/test', {
        body: { channelId: '11111111-2222-3333-4444-555555555555' },
      }),
      {} as never
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.deliveryId).toBe('d-9');
    expect(json.data.delivered).toBe(true);

    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.event).toBe('test_webhook');
    expect(mockFetch.mock.calls[0][1].headers['X-SkyNet-Signature']).toBe('sha256=sig');
  });
});
