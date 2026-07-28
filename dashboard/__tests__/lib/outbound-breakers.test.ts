/**
 * #810 — lib/outbound-breakers.ts centralises the tuned CircuitBreaker
 * config for every outbound integration so call sites can't drift out of
 * sync with each other. These tests pin the sharing semantics that make
 * that centralisation meaningful:
 *   - Telegram and SMTP are shared, low-cardinality breakers: every call
 *     site for the same integration must resolve to the SAME instance.
 *   - Per-node RPC is high-cardinality: distinct hosts get independent
 *     breakers so one dead node can never throttle any other.
 */

import { describe, it, expect, vi } from 'vitest';
import { CircuitState } from '@/lib/circuit-breaker';
import { getTelegramBreaker, getSmtpBreaker, getNodeRpcBreaker } from '@/lib/outbound-breakers';

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('outbound-breakers', () => {
  it('getTelegramBreaker() is a shared singleton across every call site', () => {
    expect(getTelegramBreaker()).toBe(getTelegramBreaker());
  });

  it('getSmtpBreaker() is a shared singleton across every call site', () => {
    expect(getSmtpBreaker()).toBe(getSmtpBreaker());
  });

  it('telegram and smtp are independent breakers from each other', () => {
    expect(getTelegramBreaker()).not.toBe(getSmtpBreaker());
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

  it('telegram/smtp breakers open after 5 consecutive failures (shared, low-cardinality tuning)', async () => {
    const cb = getTelegramBreaker();
    for (let i = 0; i < 5; i++) {
      await expect(cb.execute(() => Promise.reject(new Error('down')))).rejects.toThrow();
    }
    expect(cb.getState()).toBe(CircuitState.OPEN);
  });
});
