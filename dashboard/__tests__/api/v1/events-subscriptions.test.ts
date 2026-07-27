import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET, POST } from '@/app/api/v1/events/subscriptions/route';
import {
  GET as GET_ONE,
  PATCH,
  DELETE as DELETE_ONE,
} from '@/app/api/v1/events/subscriptions/[id]/route';
import { POST as TEST_PING } from '@/app/api/v1/events/subscriptions/[id]/test/route';
import {
  createMockRequest,
  createAuthenticatedRequest,
  mockQuery,
} from '@/lib/test-utils';

// Mock global fetch (outbound webhook attempts)
const mockFetch = vi.fn();
global.fetch = mockFetch;

const subRow = {
  id: 'sub-1',
  name: 'ops-hook',
  url: 'https://hooks.example.com/secret-path',
  secret: 's3cret',
  event_types: ['alert.fired'],
  filters: {},
  is_active: true,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  last_matched_at: null,
};

const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

const validCreateBody = {
  name: 'ops-hook',
  url: 'https://hooks.example.com/secret-path',
  eventTypes: ['alert.fired', 'alert.*'],
  filters: { severities: ['critical'] },
};

describe('GET /api/v1/events/subscriptions (#755)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns 401 without an Authorization header', async () => {
    const res = await GET(createMockRequest('GET', '/api/v1/events/subscriptions'));
    expect(res.status).toBe(401);
  });

  it('lists subscriptions with URL and secret masked', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [subRow] });

    const res = await GET(createAuthenticatedRequest('GET', '/api/v1/events/subscriptions'));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.data).toHaveLength(1);
    expect(json.data[0].urlHost).toBe('hooks.example.com');
    expect(json.data[0].url).toBeUndefined();
    expect(json.data[0].hasSecret).toBe(true);
    expect(JSON.stringify(json)).not.toContain('s3cret');
    expect(json.meta.knownEventTypes).toContain('alert.fired');
  });

  it('passes the isActive filter through to SQL', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });

    await GET(createAuthenticatedRequest('GET', '/api/v1/events/subscriptions?isActive=true'));

    expect(mockQuery.mock.calls[0][0]).toContain('is_active = $1');
    expect(mockQuery.mock.calls[0][1]).toEqual([true]);
  });

  it('returns 503 when the table is unavailable', async () => {
    mockQuery.mockRejectedValueOnce(new Error('does not exist'));

    const res = await GET(createAuthenticatedRequest('GET', '/api/v1/events/subscriptions'));
    expect(res.status).toBe(503);
  });
});

describe('POST /api/v1/events/subscriptions (#755)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns 401 without auth', async () => {
    const res = await POST(createMockRequest('POST', '/api/v1/events/subscriptions', { body: validCreateBody }));
    expect(res.status).toBe(401);
  });

  it('creates a subscription and returns the generated secret once', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [subRow] });

    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/events/subscriptions', { body: validCreateBody })
    );
    const json = await res.json();

    expect(res.status).toBe(201);
    expect(json.data.secret).toMatch(/^[a-f0-9]{64}$/);
    expect(json.data.hasSecret).toBe(true);
    expect(json.data.urlHost).toBe('hooks.example.com');
    expect(mockQuery.mock.calls[0][0]).toContain('INSERT INTO skynet.event_subscriptions');
  });

  it('rejects private/loopback webhook URLs (SSRF guard #460)', async () => {
    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/events/subscriptions', {
        body: { ...validCreateBody, url: 'http://169.254.169.254/latest/meta-data' },
      })
    );
    const json = await res.json();

    expect(res.status).toBe(400);
    expect(json.error).toContain('Webhook URL rejected');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects malformed event type patterns', async () => {
    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/events/subscriptions', {
        body: { ...validCreateBody, eventTypes: ['alert.fi*ed'] },
      })
    );

    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects an empty eventTypes list', async () => {
    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/events/subscriptions', {
        body: { ...validCreateBody, eventTypes: [] },
      })
    );
    expect(res.status).toBe(400);
  });
});

describe('GET /api/v1/events/subscriptions/:id (#755)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('returns one masked subscription', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [subRow] });

    const res = await GET_ONE(
      createAuthenticatedRequest('GET', '/api/v1/events/subscriptions/sub-1'),
      ctx('sub-1')
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.urlHost).toBe('hooks.example.com');
    expect(json.data.hasSecret).toBe(true);
    expect(JSON.stringify(json)).not.toContain('s3cret');
  });

  it('returns 404 for an unknown id', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const res = await GET_ONE(
      createAuthenticatedRequest('GET', '/api/v1/events/subscriptions/nope'),
      ctx('nope')
    );
    expect(res.status).toBe(404);
  });
});

describe('PATCH /api/v1/events/subscriptions/:id (#755)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('updates fields and keeps the response masked', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ ...subRow, is_active: false }] });

    const res = await PATCH(
      createAuthenticatedRequest('PATCH', '/api/v1/events/subscriptions/sub-1', {
        body: { isActive: false },
      }),
      ctx('sub-1')
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(mockQuery.mock.calls[0][0]).toContain('is_active = $1');
    expect(json.data.secret).toBeUndefined();
    expect(JSON.stringify(json)).not.toContain('s3cret');
  });

  it('rotates the secret and returns the new one once', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [subRow] });

    const res = await PATCH(
      createAuthenticatedRequest('PATCH', '/api/v1/events/subscriptions/sub-1', {
        body: { rotateSecret: true },
      }),
      ctx('sub-1')
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.secret).toMatch(/^[a-f0-9]{64}$/);
    expect(mockQuery.mock.calls[0][0]).toContain('secret = $1');
  });

  it('validates a new URL against the SSRF guard', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [subRow] }); // load existing for merge validation

    const res = await PATCH(
      createAuthenticatedRequest('PATCH', '/api/v1/events/subscriptions/sub-1', {
        body: { url: 'http://127.0.0.1/hook' },
      }),
      ctx('sub-1')
    );

    expect(res.status).toBe(400);
    // Only the pre-validation read ran — nothing was updated
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockQuery.mock.calls[0][0]).toContain('SELECT');
  });

  it('returns 404 for an unknown id', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const res = await PATCH(
      createAuthenticatedRequest('PATCH', '/api/v1/events/subscriptions/nope', {
        body: { name: 'renamed' },
      }),
      ctx('nope')
    );
    expect(res.status).toBe(404);
  });
});

describe('DELETE /api/v1/events/subscriptions/:id (#755)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('deletes the subscription', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 'sub-1' }] });

    const res = await DELETE_ONE(
      createAuthenticatedRequest('DELETE', '/api/v1/events/subscriptions/sub-1'),
      ctx('sub-1')
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(mockQuery.mock.calls[0][0]).toContain('DELETE FROM skynet.event_subscriptions');
  });

  it('returns 404 for an unknown id', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const res = await DELETE_ONE(
      createAuthenticatedRequest('DELETE', '/api/v1/events/subscriptions/nope'),
      ctx('nope')
    );
    expect(res.status).toBe(404);
  });
});

describe('POST /api/v1/events/subscriptions/:id/test (#755)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  const dueDelivery = {
    id: 'd-1',
    channel_id: null,
    url: 'https://hooks.example.com/secret-path',
    payload: '{}',
    signature: 'sha256=abc',
    status: 'pending',
    attempts: 1,
    max_attempts: 8,
    next_attempt_at: new Date().toISOString(),
    last_attempt_at: new Date().toISOString(),
    response_status: null,
    response_body: null,
    error: null,
    duration_ms: null,
    created_at: new Date().toISOString(),
    delivered_at: null,
  };

  it('returns 401 without auth', async () => {
    const res = await TEST_PING(createMockRequest('POST', '/api/v1/events/subscriptions/sub-1/test'), ctx('sub-1'));
    expect(res.status).toBe(401);
  });

  it('returns 404 for an unknown subscription', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const res = await TEST_PING(
      createAuthenticatedRequest('POST', '/api/v1/events/subscriptions/nope/test'),
      ctx('nope')
    );
    expect(res.status).toBe(404);
  });

  it('sends a signed test.ping through the durable queue', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [subRow] }) // load subscription
      .mockResolvedValueOnce({ rows: [{ id: 'd-1' }] }) // enqueue
      .mockResolvedValueOnce({ rows: [dueDelivery] }) // claim
      .mockResolvedValueOnce({ rows: [] }); // outcome update
    mockFetch.mockResolvedValueOnce({ status: 200, text: async () => 'ok' });

    const res = await TEST_PING(
      createAuthenticatedRequest('POST', '/api/v1/events/subscriptions/sub-1/test'),
      ctx('sub-1')
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data).toEqual({ subscriptionId: 'sub-1', deliveryId: 'd-1', outcome: 'delivered' });

    // Enqueued payload is the test envelope
    const enqueuedBody = JSON.parse(mockQuery.mock.calls[1][1][2]);
    expect(enqueuedBody.type).toBe('test.ping');
    expect(enqueuedBody.subscription).toEqual({ id: 'sub-1', name: 'ops-hook' });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
