/**
 * #810 — lib/outbound-breakers.ts centralises the tuned CircuitBreaker
 * config for every outbound integration so call sites can't drift out of
 * sync with each other.
 *
 * Post-merge fix: Telegram/SMTP used to be ONE shared breaker per
 * integration ('telegram' / 'smtp'). Two production incidents proved that
 * design wrong — a permanently-403ing dead channel (bot removed from a
 * group) eventually muted delivery to every healthy channel too, and a
 * Telegram 429 (rate limit) was counted the same as an outage. These tests
 * pin the fix:
 *   - Telegram/SMTP breakers are now keyed PER DESTINATION, so one dead
 *     destination can never suppress a different, healthy one.
 *   - Only network errors, timeouts, and 5xx trip an outbound breaker. A
 *     4xx (permanent per-destination problem) and 429 (backpressure) do not.
 *   - Per-node RPC remains high-cardinality, one breaker per host.
 */

import { describe, it, expect, vi } from 'vitest';
import { CircuitState } from '@/lib/circuit-breaker';
import {
  getTelegramBreaker,
  getSmtpBreaker,
  getNodeRpcBreaker,
  PermanentDestinationError,
  RateLimitedError,
} from '@/lib/outbound-breakers';

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('outbound-breakers', () => {
  it('getTelegramBreaker() is a shared singleton for the SAME destination', () => {
    expect(getTelegramBreaker('tok-a', 'chat-a')).toBe(getTelegramBreaker('tok-a', 'chat-a'));
  });

  it('getTelegramBreaker() gives each (botToken, chatId) destination its own breaker', () => {
    const a = getTelegramBreaker('tok-a', 'chat-a');
    const b = getTelegramBreaker('tok-a', 'chat-b'); // same bot, different chat
    const c = getTelegramBreaker('tok-b', 'chat-a'); // different bot, same chat id string
    expect(a).not.toBe(b);
    expect(a).not.toBe(c);
    expect(b).not.toBe(c);
  });

  it('getSmtpBreaker() is a shared singleton for the SAME destination', () => {
    expect(getSmtpBreaker('smtp.example.com', 'user', 'a@example.com')).toBe(
      getSmtpBreaker('smtp.example.com', 'user', 'a@example.com')
    );
  });

  it('getSmtpBreaker() gives each (host, user, recipient) destination its own breaker', () => {
    const a = getSmtpBreaker('smtp.example.com', 'user', 'a@example.com');
    const b = getSmtpBreaker('smtp.example.com', 'user', 'b@example.com');
    expect(a).not.toBe(b);
  });

  it('telegram and smtp destinations never collide with each other', () => {
    expect(getTelegramBreaker('same', 'same')).not.toBe(getSmtpBreaker('same', 'same'));
  });

  it('getNodeRpcBreaker() gives each host its own independent breaker', () => {
    const a = getNodeRpcBreaker('http://node-a.example:8545');
    const b = getNodeRpcBreaker('http://node-b.example:8545');
    expect(a).not.toBe(b);
    // Same host resolves to the same instance (repeat calls don't fragment).
    expect(getNodeRpcBreaker('http://node-a.example:8545')).toBe(a);
  });

  it('one dead node RPC breaker tripping does not affect another node', async () => {
    const dead = getNodeRpcBreaker('http://dead-node.example:8545');
    const healthy = getNodeRpcBreaker('http://healthy-node.example:8545');

    // Trip the dead node's breaker (failureThreshold=3 per outbound-breakers.ts).
    for (let i = 0; i < 3; i++) {
      await expect(dead.execute(() => Promise.reject(new Error('down')))).rejects.toThrow();
    }
    expect(dead.getState()).toBe(CircuitState.OPEN);

    // The healthy node's independent breaker is unaffected.
    expect(healthy.getState()).toBe(CircuitState.CLOSED);
    const result = await healthy.execute(async () => 'fine');
    expect(result).toBe('fine');
  });

  it('telegram/smtp breakers open after 5 consecutive real failures (shared tuning, per destination)', async () => {
    const cb = getTelegramBreaker('threshold-test-token', 'threshold-test-chat');
    for (let i = 0; i < 5; i++) {
      await expect(cb.execute(() => Promise.reject(new Error('down')))).rejects.toThrow();
    }
    expect(cb.getState()).toBe(CircuitState.OPEN);
  });

  describe('failure classification (#defect2)', () => {
    it('a 403 (PermanentDestinationError) does NOT trip the breaker', async () => {
      const cb = getTelegramBreaker('classify-403-token', 'classify-403-chat');
      for (let i = 0; i < 20; i++) {
        await expect(
          cb.execute(() => Promise.reject(new PermanentDestinationError('Telegram API error: 403', 403)))
        ).rejects.toThrow();
      }
      // Far more than failureThreshold (5) attempts, all 403 — still CLOSED.
      expect(cb.getState()).toBe(CircuitState.CLOSED);
    });

    it('a 429 (RateLimitedError) does NOT trip the breaker', async () => {
      const cb = getTelegramBreaker('classify-429-token', 'classify-429-chat');
      for (let i = 0; i < 20; i++) {
        await expect(
          cb.execute(() => Promise.reject(new RateLimitedError('Telegram API error: 429')))
        ).rejects.toThrow();
      }
      expect(cb.getState()).toBe(CircuitState.CLOSED);
    });

    it('a 5xx / generic error DOES trip the breaker after failureThreshold', async () => {
      const cb = getTelegramBreaker('classify-5xx-token', 'classify-5xx-chat');
      for (let i = 0; i < 5; i++) {
        await expect(
          cb.execute(() => Promise.reject(new Error('Telegram API error: 502 Bad Gateway')))
        ).rejects.toThrow();
      }
      expect(cb.getState()).toBe(CircuitState.OPEN);
    });

    it('a timeout / network error (AbortError-shaped) DOES trip the breaker', async () => {
      const cb = getTelegramBreaker('classify-timeout-token', 'classify-timeout-chat');
      const timeoutErr = new Error('The operation was aborted');
      timeoutErr.name = 'AbortError';
      for (let i = 0; i < 5; i++) {
        await expect(cb.execute(() => Promise.reject(timeoutErr))).rejects.toThrow();
      }
      expect(cb.getState()).toBe(CircuitState.OPEN);
    });

    it('a mix of 403s and 429s never trips the breaker no matter how many pile up', async () => {
      const cb = getTelegramBreaker('classify-mixed-token', 'classify-mixed-chat');
      for (let i = 0; i < 10; i++) {
        const err =
          i % 2 === 0
            ? new PermanentDestinationError('403', 403)
            : new RateLimitedError('429');
        await expect(cb.execute(() => Promise.reject(err))).rejects.toThrow();
      }
      expect(cb.getState()).toBe(CircuitState.CLOSED);
    });
  });

  describe('one dead destination does not suppress a healthy one (#defect2)', () => {
    it('a permanently-403 Telegram channel never opens its breaker, and a DIFFERENT healthy channel keeps working', async () => {
      const dead = getTelegramBreaker('shared-bot-token', 'dead-chat-id');
      const healthy = getTelegramBreaker('shared-bot-token', 'healthy-chat-id');

      // The dead channel 403s far past what would have tripped the old
      // shared 'telegram' breaker (failureThreshold=5).
      for (let i = 0; i < 8; i++) {
        await expect(
          dead.execute(() => Promise.reject(new PermanentDestinationError('403', 403)))
        ).rejects.toThrow();
      }
      expect(dead.getState()).toBe(CircuitState.CLOSED); // never trips (permanent, not outage)

      // The healthy, DIFFERENT destination was never touched by the dead
      // one's failures and delivers normally.
      expect(healthy.getState()).toBe(CircuitState.CLOSED);
      const result = await healthy.execute(async () => 'delivered');
      expect(result).toBe('delivered');
    });

    it('a genuinely down destination trips ONLY its own breaker, not a sibling destination', async () => {
      const down = getTelegramBreaker('shared-bot-token-2', 'down-chat-id');
      const healthy = getTelegramBreaker('shared-bot-token-2', 'fine-chat-id');

      for (let i = 0; i < 5; i++) {
        await expect(down.execute(() => Promise.reject(new Error('ETIMEDOUT')))).rejects.toThrow();
      }
      expect(down.getState()).toBe(CircuitState.OPEN);

      // Sibling destination sharing the same bot token is untouched.
      expect(healthy.getState()).toBe(CircuitState.CLOSED);
      const result = await healthy.execute(async () => 'ok');
      expect(result).toBe('ok');
    });
  });
});
