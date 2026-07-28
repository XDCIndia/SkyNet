/**
 * Unit tests for the generic CircuitBreaker primitive (lib/circuit-breaker.ts).
 *
 * Historically only lib/db/resilient-client.ts exercised this class (via
 * getCircuitBreaker('database', ...)); #810 adds three more consumers
 * (Telegram, SMTP, per-node RPC — see lib/outbound-breakers.ts) that reuse
 * it rather than reimplementing failure tracking. These tests pin the
 * state-machine behaviour every consumer depends on.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  CircuitBreaker,
  CircuitBreakerError,
  CircuitState,
  getCircuitBreaker,
  getAllCircuitBreakerMetrics,
} from '@/lib/circuit-breaker';

vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe('CircuitBreaker', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-28T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts CLOSED and passes calls through', async () => {
    const cb = new CircuitBreaker('t-closed', { failureThreshold: 3, resetTimeoutMs: 1000 });
    expect(cb.getState()).toBe(CircuitState.CLOSED);
    const result = await cb.execute(async () => 'ok');
    expect(result).toBe('ok');
    expect(cb.getState()).toBe(CircuitState.CLOSED);
  });

  it('opens after N consecutive failures (failureThreshold)', async () => {
    const cb = new CircuitBreaker('t-opens', { failureThreshold: 3, resetTimeoutMs: 30_000 });
    const failing = () => Promise.reject(new Error('boom'));

    for (let i = 0; i < 3; i++) {
      await expect(cb.execute(failing)).rejects.toThrow('boom');
    }

    expect(cb.getState()).toBe(CircuitState.OPEN);
  });

  it('short-circuits (rejects without calling fn) once OPEN — no 10s/5s wait', async () => {
    const cb = new CircuitBreaker('t-shortcircuit', { failureThreshold: 2, resetTimeoutMs: 30_000 });
    const failing = () => Promise.reject(new Error('boom'));

    await expect(cb.execute(failing)).rejects.toThrow('boom');
    await expect(cb.execute(failing)).rejects.toThrow('boom');
    expect(cb.getState()).toBe(CircuitState.OPEN);

    const fn = vi.fn().mockResolvedValue('should not run');
    await expect(cb.execute(fn)).rejects.toBeInstanceOf(CircuitBreakerError);
    // The whole point of the breaker: the wrapped fn (with its own 10s/5s
    // timeout) must never even be invoked while OPEN.
    expect(fn).not.toHaveBeenCalled();
  });

  it('transitions OPEN -> HALF_OPEN after resetTimeoutMs and allows a retry call', async () => {
    const cb = new CircuitBreaker('t-halfopen', {
      failureThreshold: 2,
      resetTimeoutMs: 30_000,
      halfOpenMaxCalls: 1,
      successThreshold: 1,
    });
    const failing = () => Promise.reject(new Error('boom'));

    await expect(cb.execute(failing)).rejects.toThrow('boom');
    await expect(cb.execute(failing)).rejects.toThrow('boom');
    expect(cb.getState()).toBe(CircuitState.OPEN);

    // Before the reset window elapses, still OPEN.
    vi.advanceTimersByTime(29_000);
    expect(cb.getState()).toBe(CircuitState.OPEN);

    // After it elapses, the breaker allows exactly one probe call through.
    vi.advanceTimersByTime(2_000);
    expect(cb.getState()).toBe(CircuitState.HALF_OPEN);

    const probe = vi.fn().mockResolvedValue('recovered');
    const result = await cb.execute(probe);
    expect(result).toBe('recovered');
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('CLOSES after enough HALF_OPEN successes (successThreshold)', async () => {
    const cb = new CircuitBreaker('t-recovers', {
      failureThreshold: 2,
      resetTimeoutMs: 10_000,
      halfOpenMaxCalls: 3,
      successThreshold: 2,
    });
    const failing = () => Promise.reject(new Error('boom'));
    await expect(cb.execute(failing)).rejects.toThrow();
    await expect(cb.execute(failing)).rejects.toThrow();
    expect(cb.getState()).toBe(CircuitState.OPEN);

    vi.advanceTimersByTime(10_001);
    expect(cb.getState()).toBe(CircuitState.HALF_OPEN);

    await cb.execute(async () => 'ok-1');
    expect(cb.getState()).toBe(CircuitState.HALF_OPEN); // one success short of successThreshold
    await cb.execute(async () => 'ok-2');
    expect(cb.getState()).toBe(CircuitState.CLOSED);

    // Fully recovered: failure count reset, so a single subsequent failure
    // does not immediately re-trip.
    await expect(cb.execute(() => Promise.reject(new Error('one-off')))).rejects.toThrow();
    expect(cb.getState()).toBe(CircuitState.CLOSED);
  });

  it('re-opens on a failure while HALF_OPEN', async () => {
    const cb = new CircuitBreaker('t-reopen', {
      failureThreshold: 2,
      resetTimeoutMs: 5_000,
      halfOpenMaxCalls: 2,
      successThreshold: 2,
    });
    await expect(cb.execute(() => Promise.reject(new Error('a')))).rejects.toThrow();
    await expect(cb.execute(() => Promise.reject(new Error('b')))).rejects.toThrow();
    expect(cb.getState()).toBe(CircuitState.OPEN);

    vi.advanceTimersByTime(5_001);
    expect(cb.getState()).toBe(CircuitState.HALF_OPEN);

    await expect(cb.execute(() => Promise.reject(new Error('still down')))).rejects.toThrow('still down');
    expect(cb.getState()).toBe(CircuitState.OPEN);
  });

  it('getCircuitBreaker() returns a shared singleton per name', () => {
    const a = getCircuitBreaker('shared-name-test', { failureThreshold: 9 });
    const b = getCircuitBreaker('shared-name-test');
    expect(a).toBe(b);
  });

  it('getAllCircuitBreakerMetrics() reports every registered breaker', () => {
    getCircuitBreaker('metrics-test-a');
    getCircuitBreaker('metrics-test-b');
    const metrics = getAllCircuitBreakerMetrics();
    expect(metrics['metrics-test-a']).toBeDefined();
    expect(metrics['metrics-test-b']).toBeDefined();
    expect(metrics['metrics-test-a']?.state).toBe(CircuitState.CLOSED);
  });
});
