/**
 * Route tests for issue #642 — status page subscriber endpoints:
 *   POST /api/v1/status/subscribe
 *   GET|POST /api/v1/status/verify
 *   GET|POST /api/v1/status/unsubscribe
 *
 * The subscriber library is mocked so these tests pin route behaviour:
 * validation, status codes, and that no raw token ever leaves the API.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createMockRequest } from '@/lib/test-utils';
import { POST as subscribePOST } from '@/app/api/v1/status/subscribe/route';
import { GET as verifyGET, POST as verifyPOST } from '@/app/api/v1/status/verify/route';
import { GET as unsubscribeGET } from '@/app/api/v1/status/unsubscribe/route';

const mocks = vi.hoisted(() => ({
  createStatusSubscriber: vi.fn(),
  sendVerificationMessage: vi.fn(),
  verifyStatusSubscriber: vi.fn(),
  unsubscribeStatusSubscriber: vi.fn(),
}));

vi.mock('@/lib/status-subscribers', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/status-subscribers')>();
  return {
    ...original,
    createStatusSubscriber: mocks.createStatusSubscriber,
    sendVerificationMessage: mocks.sendVerificationMessage,
    verifyStatusSubscriber: mocks.verifyStatusSubscriber,
    unsubscribeStatusSubscriber: mocks.unsubscribeStatusSubscriber,
  };
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('POST /api/v1/status/subscribe', () => {
  it('rejects an invalid JSON body with 400', async () => {
    const req = createMockRequest('POST', '/api/v1/status/subscribe');
    // createMockRequest only sets a body when given one; send raw invalid JSON.
    const bad = new Request('http://localhost/api/v1/status/subscribe', {
      method: 'POST',
      body: '{not json',
    });
    const res = await subscribePOST(bad as never);
    expect(res.status).toBe(400);
    expect(mocks.createStatusSubscriber).not.toHaveBeenCalled();
  });

  it('rejects an unknown channel with 400', async () => {
    const req = createMockRequest('POST', '/api/v1/status/subscribe', {
      body: { channel: 'email', target: 'ops@example.com' },
    });
    const res = await subscribePOST(req);
    expect(res.status).toBe(400);
    expect(mocks.createStatusSubscriber).not.toHaveBeenCalled();
  });

  it('rejects an SSRF webhook target with 400', async () => {
    const req = createMockRequest('POST', '/api/v1/status/subscribe', {
      body: { channel: 'webhook', target: 'https://169.254.169.254/latest' },
    });
    const res = await subscribePOST(req);
    expect(res.status).toBe(400);
    expect(mocks.createStatusSubscriber).not.toHaveBeenCalled();
  });

  it('creates a pending subscriber, sends verification, and leaks no tokens', async () => {
    mocks.createStatusSubscriber.mockResolvedValueOnce({
      id: 'sub-1',
      channel: 'webhook',
      target: 'https://hooks.example.com/x',
      verificationToken: 'v'.repeat(32),
      unsubscribeToken: 'u'.repeat(32),
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    mocks.sendVerificationMessage.mockResolvedValueOnce(true);

    const req = createMockRequest('POST', '/api/v1/status/subscribe', {
      body: { channel: 'webhook', target: 'https://hooks.example.com/x' },
    });
    const res = await subscribePOST(req);
    const data = await res.json();

    expect(res.status).toBe(202);
    expect(data.success).toBe(true);
    expect(JSON.stringify(data)).not.toContain('v'.repeat(32));
    expect(JSON.stringify(data)).not.toContain('u'.repeat(32));
    expect(mocks.sendVerificationMessage).toHaveBeenCalledOnce();
  });

  it('returns 503 when the subscribers table is not migrated yet', async () => {
    mocks.createStatusSubscriber.mockRejectedValueOnce(
      new Error('relation "skynet.status_subscribers" does not exist'),
    );
    const req = createMockRequest('POST', '/api/v1/status/subscribe', {
      body: { channel: 'telegram', target: '-100123' },
    });
    const res = await subscribePOST(req);
    expect(res.status).toBe(503);
  });
});

describe('GET|POST /api/v1/status/verify', () => {
  it('400s without a token', async () => {
    const res = await verifyGET(createMockRequest('GET', '/api/v1/status/verify'));
    expect(res.status).toBe(400);
  });

  it('verifies via query-token (clicked link)', async () => {
    mocks.verifyStatusSubscriber.mockResolvedValueOnce('verified');
    const res = await verifyGET(
      createMockRequest('GET', `/api/v1/status/verify?token=${'a'.repeat(32)}`),
    );
    const data = await res.json();
    expect(res.status).toBe(200);
    expect(data.status).toBe('verified');
  });

  it('verifies via POST body', async () => {
    mocks.verifyStatusSubscriber.mockResolvedValueOnce('already_verified');
    const res = await verifyPOST(
      createMockRequest('POST', '/api/v1/status/verify', { body: { token: 'a'.repeat(32) } }),
    );
    expect(res.status).toBe(200);
  });

  it('410s expired tokens so the user knows to re-subscribe', async () => {
    mocks.verifyStatusSubscriber.mockResolvedValueOnce('expired');
    const res = await verifyGET(
      createMockRequest('GET', `/api/v1/status/verify?token=${'a'.repeat(32)}`),
    );
    expect(res.status).toBe(410);
  });

  it('400s invalid tokens', async () => {
    mocks.verifyStatusSubscriber.mockResolvedValueOnce('invalid');
    const res = await verifyGET(
      createMockRequest('GET', `/api/v1/status/verify?token=${'a'.repeat(32)}`),
    );
    expect(res.status).toBe(400);
  });
});

describe('GET /api/v1/status/unsubscribe', () => {
  it('400s without a token', async () => {
    const res = await unsubscribeGET(createMockRequest('GET', '/api/v1/status/unsubscribe'));
    expect(res.status).toBe(400);
  });

  it('unsubscribes via the capability token and is idempotent', async () => {
    mocks.unsubscribeStatusSubscriber.mockResolvedValueOnce('unsubscribed');
    const res = await unsubscribeGET(
      createMockRequest('GET', `/api/v1/status/unsubscribe?token=${'a'.repeat(32)}`),
    );
    expect(res.status).toBe(200);

    mocks.unsubscribeStatusSubscriber.mockResolvedValueOnce('already_unsubscribed');
    const res2 = await unsubscribeGET(
      createMockRequest('GET', `/api/v1/status/unsubscribe?token=${'a'.repeat(32)}`),
    );
    expect(res2.status).toBe(200);
  });

  it('400s invalid tokens', async () => {
    mocks.unsubscribeStatusSubscriber.mockResolvedValueOnce('invalid');
    const res = await unsubscribeGET(
      createMockRequest('GET', `/api/v1/status/unsubscribe?token=${'a'.repeat(32)}`),
    );
    expect(res.status).toBe(400);
  });
});
