import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createHmac } from 'crypto';
import {
  signWebhookPayload,
  computeBackoffMs,
  enqueueWebhookDelivery,
  processDeliveryById,
  processDueWebhookDeliveries,
  replayWebhookDelivery,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_DELIVERY_HEADER,
} from '@/lib/webhook-queue';
import { mockQuery } from '@/lib/test-utils';
import { recordDelivery } from '@/lib/channel-health';

// #1165: health bookkeeping has its own tests; here it is only observed.
vi.mock('@/lib/channel-health', () => ({ recordDelivery: vi.fn().mockResolvedValue(undefined) }));

// Mock global fetch (HTTP attempts)
const mockFetch = vi.fn();
global.fetch = mockFetch;

const dueRow = {
  id: 'd-1',
  channel_id: 'ch-1',
  url: 'https://hooks.example.com/alert',
  payload: '{"event":"test"}',
  signature: 'sha256=abc123',
  status: 'pending',
  attempts: 1, // after claim increment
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

describe('Webhook delivery queue (#727)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.WEBHOOK_MAX_ATTEMPTS;
    delete process.env.WEBHOOK_BASE_BACKOFF_MS;
    delete process.env.WEBHOOK_MAX_BACKOFF_MS;
  });

  describe('signWebhookPayload', () => {
    it('computes a deterministic GitHub-style HMAC-SHA256 signature', () => {
      const body = '{"a":1}';
      const expected =
        'sha256=' + createHmac('sha256', 's3cret').update(body, 'utf8').digest('hex');

      expect(signWebhookPayload(body, 's3cret')).toBe(expected);
      expect(signWebhookPayload(body, 's3cret')).toMatch(/^sha256=[0-9a-f]{64}$/);
      // Different secret → different signature
      expect(signWebhookPayload(body, 'other')).not.toBe(expected);
    });
  });

  describe('computeBackoffMs', () => {
    const config = { maxAttempts: 8, baseBackoffMs: 1000, maxBackoffMs: 60_000 };

    it('grows exponentially with jitter, within ±20% of base * 2^(n-1)', () => {
      for (let attempt = 1; attempt <= 4; attempt++) {
        const exp = 1000 * 2 ** (attempt - 1);
        for (let i = 0; i < 50; i++) {
          const ms = computeBackoffMs(attempt, config);
          expect(ms).toBeGreaterThanOrEqual(exp * 0.8 - 1);
          expect(ms).toBeLessThanOrEqual(exp * 1.2 + 1);
        }
      }
    });

    it('is capped at maxBackoffMs', () => {
      for (let i = 0; i < 20; i++) {
        expect(computeBackoffMs(20, config)).toBeLessThanOrEqual(60_000);
      }
    });
  });

  describe('enqueueWebhookDelivery', () => {
    it('persists the exact body and a pre-computed signature — never the secret', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ id: 'd-1' }] });

      const id = await enqueueWebhookDelivery({
        channelId: 'ch-1',
        url: 'https://hooks.example.com/alert',
        payload: { event: 'incident', n: 1 },
        secret: 'top-secret',
      });

      expect(id).toBe('d-1');
      const [sql, params] = mockQuery.mock.calls[0];
      expect(sql).toContain('INSERT INTO skynet.webhook_deliveries');
      expect(params[0]).toBe('ch-1');
      expect(params[1]).toBe('https://hooks.example.com/alert');
      expect(params[2]).toBe('{"event":"incident","n":1}');
      expect(params[3]).toBe(signWebhookPayload('{"event":"incident","n":1}', 'top-secret'));
      // The raw secret must never reach the database
      expect(params).not.toContain('top-secret');
      expect(JSON.stringify(params)).not.toContain('top-secret');
    });

    it('stores a null signature when no secret is configured', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ id: 'd-2' }] });

      await enqueueWebhookDelivery({ url: 'https://hooks.example.com/x', payload: {} });

      expect(mockQuery.mock.calls[0][1][3]).toBeNull();
    });

    it('returns null when the table is unavailable (pre-migration fallback)', async () => {
      mockQuery.mockRejectedValueOnce(new Error('relation "skynet.webhook_deliveries" does not exist'));

      const id = await enqueueWebhookDelivery({ url: 'https://x.example.com', payload: {} });
      expect(id).toBeNull();
    });
  });

  describe('processDeliveryById', () => {
    it('delivers with signature + delivery-id headers and marks the row delivered', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [dueRow] }) // claim
        .mockResolvedValueOnce({ rows: [] }); // outcome update
      mockFetch.mockResolvedValueOnce({ status: 200, text: async () => 'ok' });

      const outcome = await processDeliveryById('d-1');

      expect(outcome).toBe('delivered');
      const [url, init] = mockFetch.mock.calls[0];
      expect(url).toBe('https://hooks.example.com/alert');
      expect(init.method).toBe('POST');
      expect(init.body).toBe('{"event":"test"}');
      expect(init.headers[WEBHOOK_SIGNATURE_HEADER]).toBe('sha256=abc123');
      expect(init.headers[WEBHOOK_DELIVERY_HEADER]).toBe('d-1');
      expect(init.redirect).toBe('manual');

      const updateSql = mockQuery.mock.calls[1][0];
      expect(updateSql).toContain("SET status = $2");
      expect(mockQuery.mock.calls[1][1][1]).toBe('delivered');
    });

    it('skips when the row is not pending/due (already claimed)', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const outcome = await processDeliveryById('d-1');

      expect(outcome).toBe('skipped');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('schedules an exponential-backoff retry on failure while budget remains', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [{ ...dueRow, attempts: 1, max_attempts: 3 }] })
        .mockResolvedValueOnce({ rows: [] });
      mockFetch.mockRejectedValueOnce(new Error('ECONNREFUSED'));

      const outcome = await processDeliveryById('d-1');

      expect(outcome).toBe('retried');
      const [updateSql, params] = mockQuery.mock.calls[1];
      expect(updateSql).toContain("status = 'pending'");
      expect(updateSql).toContain("next_attempt_at = NOW() + $2 * INTERVAL '1 millisecond'");
      // attempt 1 → base 30 s ±20%
      expect(params[1]).toBeGreaterThanOrEqual(24_000 - 1);
      expect(params[1]).toBeLessThanOrEqual(36_000 + 1);
      expect(params[4]).toBe('ECONNREFUSED');
    });

    it('marks the row failed when the attempt budget is exhausted', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [{ ...dueRow, attempts: 3, max_attempts: 3 }] })
        .mockResolvedValueOnce({ rows: [] });
      mockFetch.mockResolvedValueOnce({ status: 500, text: async () => 'boom' });

      const outcome = await processDeliveryById('d-1');

      expect(outcome).toBe('failed');
      expect(mockQuery.mock.calls[1][1][1]).toBe('failed');
      expect(mockQuery.mock.calls[1][1][2]).toBe(500);
    });

    it('feeds channel health on FINAL outcomes only (#1165)', async () => {
      // exhausted failure -> counted
      mockQuery
        .mockResolvedValueOnce({ rows: [{ ...dueRow, attempts: 3, max_attempts: 3 }] })
        .mockResolvedValueOnce({ rows: [] });
      mockFetch.mockResolvedValueOnce({ status: 502, text: async () => 'bad gateway' });
      await processDeliveryById('d-1');
      expect(recordDelivery).toHaveBeenLastCalledWith('alert_channels', 'ch-1', false, 'HTTP 502');

      // retryable failure -> not counted yet
      vi.mocked(recordDelivery).mockClear();
      mockQuery.mockResolvedValueOnce({ rows: [dueRow] }).mockResolvedValueOnce({ rows: [] });
      mockFetch.mockResolvedValueOnce({ status: 500, text: async () => 'x' });
      expect(await processDeliveryById('d-1')).toBe('retried');
      expect(recordDelivery).not.toHaveBeenCalled();

      // success on an event-subscription delivery -> reset
      mockQuery
        .mockResolvedValueOnce({ rows: [{ ...dueRow, channel_id: null, subscription_id: 'sub-1' }] })
        .mockResolvedValueOnce({ rows: [] });
      mockFetch.mockResolvedValueOnce({ status: 200, text: async () => 'ok' });
      await processDeliveryById('d-1');
      expect(recordDelivery).toHaveBeenCalledWith('event_subscriptions', 'sub-1', true, expect.any(String));
    });

    it('treats 3xx as failure (redirect-to-internal bypass stays closed)', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [dueRow] })
        .mockResolvedValueOnce({ rows: [] });
      mockFetch.mockResolvedValueOnce({ status: 302, text: async () => '' });

      const outcome = await processDeliveryById('d-1');

      expect(outcome).toBe('retried');
    });
  });

  describe('processDueWebhookDeliveries', () => {
    it('sweeps due rows and tallies outcomes', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [{ id: 'd-1' }, { id: 'd-2' }] }) // due select
        .mockResolvedValueOnce({ rows: [dueRow] }) // claim d-1
        .mockResolvedValueOnce({ rows: [] }) // outcome d-1
        .mockResolvedValueOnce({ rows: [{ ...dueRow, id: 'd-2', attempts: 3, max_attempts: 3 }] }) // claim d-2
        .mockResolvedValueOnce({ rows: [] }); // outcome d-2
      mockFetch
        .mockResolvedValueOnce({ status: 200, text: async () => 'ok' })
        .mockResolvedValueOnce({ status: 500, text: async () => 'no' });

      const result = await processDueWebhookDeliveries();

      expect(result).toEqual({ claimed: 2, delivered: 1, retried: 0, failed: 1 });
      expect(mockQuery.mock.calls[0][0]).toContain("status = 'pending' AND next_attempt_at <= NOW()");
    });

    it('returns zeros when the table does not exist yet', async () => {
      mockQuery.mockRejectedValueOnce(new Error('does not exist'));

      const result = await processDueWebhookDeliveries();

      expect(result).toEqual({ claimed: 0, delivered: 0, retried: 0, failed: 0 });
    });
  });

  describe('replayWebhookDelivery', () => {
    it('resets the row to pending with a fresh budget', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ id: 'd-1' }] });

      const found = await replayWebhookDelivery('d-1');

      expect(found).toBe(true);
      const [sql, params] = mockQuery.mock.calls[0];
      expect(sql).toContain("SET status = 'pending', attempts = 0");
      expect(params).toEqual(['d-1']);
    });

    it('returns false for an unknown id', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      expect(await replayWebhookDelivery('nope')).toBe(false);
    });
  });
});
