import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  generateSecret,
  isValidEventTypePattern,
  eventTypeMatches,
  matchesSubscription,
  maskSubscription,
  createSubscription,
  updateSubscription,
  deleteSubscription,
  publishEvent,
  KNOWN_EVENT_TYPES,
} from '@/lib/event-subscriptions';
import { signWebhookPayload } from '@/lib/webhook-queue';
import { mockQuery } from '@/lib/test-utils';

// Mock global fetch (outbound webhook attempts)
const mockFetch = vi.fn();
global.fetch = mockFetch;

const subRow = {
  id: 'sub-1',
  name: 'ops-hook',
  url: 'https://hooks.example.com/secret-path',
  secret: 's3cret',
  event_types: ['alert.fired'],
  filters: { severities: ['critical'] },
  is_active: true,
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  last_matched_at: null,
};

describe('event subscriptions (#755)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('generateSecret', () => {
    it('returns 64 hex chars, unique per call', () => {
      const a = generateSecret();
      const b = generateSecret();
      expect(a).toMatch(/^[a-f0-9]{64}$/);
      expect(a).not.toBe(b);
    });
  });

  describe('isValidEventTypePattern', () => {
    it('accepts exact types, namespace wildcards, and "*"', () => {
      expect(isValidEventTypePattern('alert.fired')).toBe(true);
      expect(isValidEventTypePattern('alert.*')).toBe(true);
      expect(isValidEventTypePattern('*')).toBe(true);
      expect(isValidEventTypePattern('chain.head.finalized')).toBe(true);
    });

    it('rejects malformed patterns', () => {
      expect(isValidEventTypePattern('')).toBe(false);
      expect(isValidEventTypePattern('alert')).toBe(false); // single segment
      expect(isValidEventTypePattern('alert.')).toBe(false);
      expect(isValidEventTypePattern('.*')).toBe(false);
      expect(isValidEventTypePattern('alert..fired')).toBe(false);
      expect(isValidEventTypePattern('alert.fi*ed')).toBe(false);
      expect(isValidEventTypePattern('ALERT.FIRED')).toBe(false);
    });
  });

  describe('eventTypeMatches', () => {
    it('matches exact, wildcard, and star patterns', () => {
      expect(eventTypeMatches('alert.fired', 'alert.fired')).toBe(true);
      expect(eventTypeMatches('alert.fired', 'alert.resolved')).toBe(false);
      expect(eventTypeMatches('alert.*', 'alert.resolved')).toBe(true);
      expect(eventTypeMatches('alert.*', 'alertx.fired')).toBe(false);
      expect(eventTypeMatches('alert.*', 'alert')).toBe(false);
      expect(eventTypeMatches('*', 'anything.at.all')).toBe(true);
    });
  });

  describe('matchesSubscription', () => {
    it('matches on event type alone when no filters are set', () => {
      expect(
        matchesSubscription(
          { eventTypes: ['alert.*'], filters: {} },
          { type: 'alert.fired' }
        )
      ).toBe(true);
    });

    it('rejects when the event type is not subscribed', () => {
      expect(
        matchesSubscription(
          { eventTypes: ['node.down'], filters: {} },
          { type: 'alert.fired' }
        )
      ).toBe(false);
    });

    it('applies severity / chainId / nodeId filters conjunctively', () => {
      const sub = {
        eventTypes: ['alert.fired'],
        filters: { severities: ['critical' as const], chainIds: [51], nodeIds: ['node-1'] },
      };
      const base = { type: 'alert.fired', severity: 'critical' as const, chainId: 51, nodeId: 'node-1' };
      expect(matchesSubscription(sub, base)).toBe(true);
      expect(matchesSubscription(sub, { ...base, severity: 'warning' })).toBe(false);
      expect(matchesSubscription(sub, { ...base, chainId: 50 })).toBe(false);
      expect(matchesSubscription(sub, { ...base, nodeId: 'node-2' })).toBe(false);
    });

    it('never matches an event missing the filtered attribute', () => {
      const sub = { eventTypes: ['alert.fired'], filters: { severities: ['critical' as const] } };
      expect(matchesSubscription(sub, { type: 'alert.fired' })).toBe(false);
    });
  });

  describe('maskSubscription', () => {
    it('reduces the URL to host and the secret to a boolean', () => {
      const masked = maskSubscription({
        id: 'sub-1',
        name: 'ops-hook',
        url: 'https://hooks.example.com/secret-path?token=abc',
        secret: 's3cret',
        eventTypes: ['alert.fired'],
        filters: {},
        isActive: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        lastMatchedAt: null,
      });

      expect(masked.urlHost).toBe('hooks.example.com');
      expect((masked as any).url).toBeUndefined();
      expect(masked.hasSecret).toBe(true);
      expect(JSON.stringify(masked)).not.toContain('s3cret');
    });
  });

  describe('createSubscription', () => {
    it('persists the subscription and returns the generated secret once', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [subRow] });

      const { subscription, secret } = await createSubscription({
        name: 'ops-hook',
        url: 'https://hooks.example.com/secret-path',
        eventTypes: ['alert.fired'],
        filters: { severities: ['critical'] },
      });

      expect(secret).toMatch(/^[a-f0-9]{64}$/);
      const [sql, params] = mockQuery.mock.calls[0];
      expect(sql).toContain('INSERT INTO skynet.event_subscriptions');
      expect(params[1]).toBe('https://hooks.example.com/secret-path');
      expect(params[3]).toEqual(['alert.fired']);
      expect(params[4]).toBe('{"severities":["critical"]}');
      // Response stays masked even though the row carries the plaintext secret
      expect(subscription.hasSecret).toBe(true);
      expect((subscription as any).secret).toBeUndefined();
      expect(subscription.urlHost).toBe('hooks.example.com');
    });

    it('uses a caller-provided secret when given', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [subRow] });

      const { secret } = await createSubscription({
        name: 'ops-hook',
        url: 'https://hooks.example.com/x',
        eventTypes: ['*'],
        secret: 'my-own-secret',
      });

      expect(secret).toBe('my-own-secret');
      expect(mockQuery.mock.calls[0][1][2]).toBe('my-own-secret');
    });
  });

  describe('updateSubscription', () => {
    it('updates only the provided fields', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [subRow] });

      const updated = await updateSubscription('sub-1', { isActive: false });

      expect(updated).not.toBeNull();
      const [sql, params] = mockQuery.mock.calls[0];
      expect(sql).toContain('UPDATE skynet.event_subscriptions SET is_active = $1');
      expect(sql).not.toContain('url = ');
      expect(params).toEqual([false, 'sub-1']);
    });

    it('rotates the secret and returns the new one once', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [subRow] });

      const updated = await updateSubscription('sub-1', { rotateSecret: true });

      expect(updated?.rotatedSecret).toMatch(/^[a-f0-9]{64}$/);
      expect(mockQuery.mock.calls[0][0]).toContain('secret = $1');
      expect(JSON.stringify(updated?.subscription)).not.toContain(updated!.rotatedSecret!);
    });

    it('returns null for an unknown id', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });
      expect(await updateSubscription('nope', { name: 'x' })).toBeNull();
    });
  });

  describe('deleteSubscription', () => {
    it('returns whether a row was deleted', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ id: 'sub-1' }] });
      expect(await deleteSubscription('sub-1')).toBe(true);

      mockQuery.mockResolvedValueOnce({ rows: [] });
      expect(await deleteSubscription('nope')).toBe(false);
    });
  });

  describe('publishEvent', () => {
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

    it('enqueues a signed delivery for each matching active subscription', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [subRow] }) // load active subs
        .mockResolvedValueOnce({ rows: [{ id: 'd-1' }] }) // enqueue
        .mockResolvedValueOnce({ rows: [dueDelivery] }) // claim
        .mockResolvedValueOnce({ rows: [] }) // outcome update
        .mockResolvedValueOnce({ rows: [] }); // last_matched_at
      mockFetch.mockResolvedValueOnce({ status: 200, text: async () => 'ok' });

      const result = await publishEvent({
        type: 'alert.fired',
        severity: 'critical',
        nodeId: 'node-1',
        data: { title: 'sync stall' },
      });

      expect(result).toEqual({ matched: 1, delivered: 1, failed: 0 });

      // Enqueue persisted the envelope payload and an HMAC of it
      const [enqueueSql, enqueueParams] = mockQuery.mock.calls[1];
      expect(enqueueSql).toContain('INSERT INTO skynet.webhook_deliveries');
      const body = JSON.parse(enqueueParams[2]);
      expect(body.type).toBe('alert.fired');
      expect(body.severity).toBe('critical');
      expect(body.nodeId).toBe('node-1');
      expect(body.data).toEqual({ title: 'sync stall' });
      expect(body.subscription).toEqual({ id: 'sub-1', name: 'ops-hook' });
      expect(enqueueParams[3]).toBe(signWebhookPayload(enqueueParams[2], 's3cret'));

      // Match timestamp recorded
      expect(mockQuery.mock.calls[4][0]).toContain('last_matched_at = NOW()');
    });

    it('skips subscriptions whose filters do not match', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [subRow] }); // severity filter: critical only

      const result = await publishEvent({ type: 'alert.fired', severity: 'warning' });

      expect(result).toEqual({ matched: 0, delivered: 0, failed: 0 });
      expect(mockFetch).not.toHaveBeenCalled();
      expect(mockQuery).toHaveBeenCalledTimes(1);
    });

    it('returns zeros quietly when the table is unavailable (pre-migration)', async () => {
      mockQuery.mockRejectedValueOnce(new Error('relation "skynet.event_subscriptions" does not exist'));

      const result = await publishEvent({ type: 'alert.fired' });

      expect(result).toEqual({ matched: 0, delivered: 0, failed: 0 });
    });

    it('never throws when a delivery fails', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [subRow] })
        .mockResolvedValueOnce({ rows: [{ id: 'd-1' }] })
        .mockResolvedValueOnce({ rows: [{ ...dueDelivery, attempts: 8, max_attempts: 8 }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] });
      mockFetch.mockRejectedValueOnce(new Error('ECONNREFUSED'));

      const result = await publishEvent({ type: 'alert.fired', severity: 'critical' });

      expect(result).toEqual({ matched: 1, delivered: 0, failed: 1 });
    });
  });

  it('exposes the known event type registry', () => {
    expect(KNOWN_EVENT_TYPES).toContain('alert.fired');
    expect(KNOWN_EVENT_TYPES).toContain('alert.resolved');
  });
});
