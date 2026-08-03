/**
 * attemptDelivery (via processDeliveryById) — SSRF guard (#965).
 *
 * webhook-queue.ts's attemptDelivery() is the single fetch chokepoint for
 * every webhook delivery path in the app (alert channels, event
 * subscriptions, status-page subscribers, escalation). row.url is
 * operator-supplied, screened once at write time only by
 * webhookUrlValidationError(). Before #965 this already set
 * redirect:'manual', but had no resolve-time re-check, leaving the
 * registration-time-vs-delivery-time DNS-rebinding window open.
 *
 * These tests exercise the real processDeliveryById + the real
 * guardedFetch / resolveTimeHostError implementation — only global.fetch
 * and the DB query layer are mocked.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { processDeliveryById } from '@/lib/webhook-queue';
import { mockQuery } from '@/lib/test-utils';

const mockFetch = vi.fn();
global.fetch = mockFetch;

function dueRowWithUrl(url: string) {
  return {
    id: 'd-1',
    channel_id: 'ch-1',
    url,
    payload: '{"event":"test"}',
    signature: null,
    status: 'pending',
    attempts: 1,
    max_attempts: 3,
    next_attempt_at: new Date().toISOString(),
    last_attempt_at: new Date().toISOString(),
    response_status: null,
    response_body: null,
    error: null,
    duration_ms: null,
    created_at: new Date().toISOString(),
    delivered_at: null,
  };
}

describe('webhook delivery — SSRF guard (#965)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refuses a loopback delivery URL without ever calling fetch, and schedules a retry', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [dueRowWithUrl('http://127.0.0.1:8080/hook')] })
      .mockResolvedValueOnce({ rows: [] });

    const outcome = await processDeliveryById('d-1');

    expect(outcome).toBe('retried');
    expect(mockFetch).not.toHaveBeenCalled();
    const [updateSql, params] = mockQuery.mock.calls[1];
    expect(updateSql).toContain("status = 'pending'");
    expect(String(params[4])).toMatch(/guardedFetch refused/i);
  });

  it('refuses the cloud metadata address without ever calling fetch', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [dueRowWithUrl('http://169.254.169.254/latest/meta-data/')] })
      .mockResolvedValueOnce({ rows: [] });

    const outcome = await processDeliveryById('d-1');

    expect(outcome).toBe('retried');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('refuses a private RFC1918 delivery URL without ever calling fetch', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [dueRowWithUrl('http://10.0.0.5:8080/hook')] })
      .mockResolvedValueOnce({ rows: [] });

    const outcome = await processDeliveryById('d-1');

    expect(outcome).toBe('retried');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('does not let a redirect from an otherwise-valid delivery URL escape the guard', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [dueRowWithUrl('https://65.21.71.4/hook')] })
      .mockResolvedValueOnce({ rows: [] });
    mockFetch.mockResolvedValueOnce({
      status: 302,
      text: async () => '',
    });

    const outcome = await processDeliveryById('d-1');

    expect(outcome).toBe('retried');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('still delivers to a legitimate public URL', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [dueRowWithUrl('https://65.21.71.4/hook')] })
      .mockResolvedValueOnce({ rows: [] });
    mockFetch.mockResolvedValueOnce({ status: 200, text: async () => 'ok' });

    const outcome = await processDeliveryById('d-1');

    expect(outcome).toBe('delivered');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
