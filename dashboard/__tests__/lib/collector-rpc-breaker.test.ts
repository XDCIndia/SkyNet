/**
 * #810 — circuit breaker coverage for lib/collector.ts's per-node RPC calls.
 *
 * Per-node collection is high-cardinality by design (lib/outbound-breakers.ts
 * getNodeRpcBreaker(hostKey)): one breaker per node host, so a single
 * unresponsive node opens quickly (failureThreshold: 3) and never throttles
 * collection for any other node.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('@/lib/db', () => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
}));

vi.mock('@/lib/prometheus', () => ({
  queryPrometheus: vi.fn(),
  PROMETHEUS_QUERIES: {},
}));

vi.mock('@/lib/public-host', () => ({
  resolveTimeHostError: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/self-monitor', () => ({
  recordSelfMetric: vi.fn(),
  SELF_METRIC: {},
}));

vi.mock('@/lib/metrics', () => ({
  recordCollectorCycle: vi.fn(),
  recordCollectorErrors: vi.fn(),
}));

import { _rpcCallForTests as rpcCall } from '@/lib/collector';
import { CircuitState } from '@/lib/circuit-breaker';
import { getNodeRpcBreaker } from '@/lib/outbound-breakers';

const mockFetch = vi.fn();
global.fetch = mockFetch;

const DEAD_NODE = 'http://dead-node.example:8545';
const HEALTHY_NODE = 'http://healthy-node.example:8545';

describe('lib/collector.ts — per-node RPC circuit breaker (#810)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-28T00:00:00.000Z'));
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getNodeRpcBreaker(DEAD_NODE).forceClose();
    getNodeRpcBreaker(HEALTHY_NODE).forceClose();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('opens after 3 consecutive failures for that host and stops calling fetch', async () => {
    mockFetch.mockRejectedValue(new Error('ECONNREFUSED'));

    for (let i = 0; i < 3; i++) {
      const result = await rpcCall('eth_blockNumber', [], DEAD_NODE);
      // Never throws to the caller — degrades to null, exactly like before.
      expect(result).toBeNull();
    }
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(getNodeRpcBreaker(DEAD_NODE).getState()).toBe(CircuitState.OPEN);

    // 4th call short-circuits: no network attempt, still degrades to null
    // (no data loss for the caller — collectNodeMetrics already treats null
    // as "metrics unavailable this cycle", not a crash).
    mockFetch.mockClear();
    const result = await rpcCall('eth_blockNumber', [], DEAD_NODE);
    expect(result).toBeNull();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('one dead node does not throttle a different, healthy node', async () => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url === DEAD_NODE) throw new Error('ECONNREFUSED');
      return {
        ok: true,
        json: async () => ({ jsonrpc: '2.0', id: 1, result: '0x64' }),
      };
    });

    for (let i = 0; i < 3; i++) {
      await rpcCall('eth_blockNumber', [], DEAD_NODE);
    }
    expect(getNodeRpcBreaker(DEAD_NODE).getState()).toBe(CircuitState.OPEN);

    // The healthy node's independent breaker is untouched and still serves
    // real data.
    const result = await rpcCall('eth_blockNumber', [], HEALTHY_NODE);
    expect(result).toBe('0x64');
    expect(getNodeRpcBreaker(HEALTHY_NODE).getState()).toBe(CircuitState.CLOSED);
  });

  it('a well-formed JSON-RPC error response does not count against the breaker (endpoint is healthy)', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      json: async () => ({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } }),
    });

    for (let i = 0; i < 5; i++) {
      const result = await rpcCall('some_unsupported_method', [], HEALTHY_NODE);
      expect(result).toBeNull();
    }
    // 5 application-level errors, well past the failureThreshold of 3 — the
    // breaker must still be CLOSED because the transport never failed.
    expect(getNodeRpcBreaker(HEALTHY_NODE).getState()).toBe(CircuitState.CLOSED);
  });

  it('HALF_OPEN: after resetTimeoutMs elapses, the node is retried', async () => {
    mockFetch.mockRejectedValue(new Error('ECONNREFUSED'));
    for (let i = 0; i < 3; i++) {
      await rpcCall('eth_blockNumber', [], DEAD_NODE);
    }
    expect(getNodeRpcBreaker(DEAD_NODE).getState()).toBe(CircuitState.OPEN);

    mockFetch.mockClear();
    vi.advanceTimersByTime(15_001); // resetTimeoutMs from lib/outbound-breakers.ts

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ jsonrpc: '2.0', id: 1, result: '0xff' }),
    });
    const result = await rpcCall('eth_blockNumber', [], DEAD_NODE);
    expect(result).toBe('0xff');
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(getNodeRpcBreaker(DEAD_NODE).getState()).toBe(CircuitState.CLOSED);
  });
});
