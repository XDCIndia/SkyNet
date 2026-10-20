/**
 * Route tests for GET /api/metrics (#410).
 *
 * The route was deleted in #513 for leaking operator fields anonymously and
 * is restored behind Bearer auth with structured RPC error reporting:
 * rpcCall no longer swallows failures into `null`; the response carries an
 * `rpc` block reporting 'ok' | 'partial' | 'failed' with per-method errors.
 *
 * Prometheus is mocked (queryPrometheus → null); the JSON-RPC leg is mocked
 * by stubbing global fetch keyed on the request body's `method`.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/metrics/nodes/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';

vi.mock('@/lib/prometheus', () => ({
  queryPrometheus: vi.fn(async () => null),
  PROMETHEUS_QUERIES: new Proxy({}, { get: () => 'mocked_query' }),
  masternodeQueries: () => null,
}));

type RpcBehavior =
  | { kind: 'result'; result: unknown }
  | { kind: 'rpcError'; message: string }
  | { kind: 'throw' };

function mockRpc(behaviors: Record<string, RpcBehavior>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: { body: string }) => {
      const { method } = JSON.parse(init.body);
      const behavior = behaviors[method] ?? { kind: 'throw' as const };
      if (behavior.kind === 'throw') throw new Error('connection refused');
      if (behavior.kind === 'rpcError') {
        return {
          ok: true,
          json: async () => ({ jsonrpc: '2.0', id: 1, error: { message: behavior.message } }),
        } as Response;
      }
      return {
        ok: true,
        json: async () => ({ jsonrpc: '2.0', id: 1, result: behavior.result }),
      } as Response;
    })
  );
}

const authed = () => createAuthenticatedRequest('GET', '/api/metrics');

describe('GET /api/metrics (#410)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockResolvedValue([{ max_height: '0' }]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rejects anonymous callers (#513: coinbase/wallet/stake must not be public)', async () => {
    mockRpc({});
    const res = await GET(createMockRequest('GET', '/api/metrics'));
    expect(res.status).toBe(401);
  });

  it('reports rpc.status ok when both RPC calls succeed', async () => {
    mockRpc({
      eth_coinbase: { kind: 'result', result: '0xabc123' },
      admin_nodeInfo: { kind: 'result', result: { name: 'XDC/v1.4.6' } },
    });

    const res = await GET(authed());
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.rpc).toEqual({ status: 'ok', errors: [] });
    expect(data.blockchain.coinbase).toBe('xdcabc123');
    expect(data.blockchain.clientVersion).toBe('XDC/v1.4.6');
  });

  it('reports rpc.status partial with the failing method when one RPC fails', async () => {
    mockRpc({
      eth_coinbase: { kind: 'throw' },
      admin_nodeInfo: { kind: 'result', result: { name: 'XDC/v1.4.6' } },
    });

    const res = await GET(authed());
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.rpc.status).toBe('partial');
    expect(data.rpc.errors).toEqual([
      { method: 'eth_coinbase', error: 'connection refused' },
    ]);
    expect(data.blockchain.coinbase).toBe('');
    expect(data.blockchain.clientVersion).toBe('XDC/v1.4.6');
  });

  it('reports rpc.status failed when every RPC call fails', async () => {
    mockRpc({
      eth_coinbase: { kind: 'throw' },
      admin_nodeInfo: { kind: 'throw' },
    });

    const res = await GET(authed());
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.rpc.status).toBe('failed');
    expect(data.rpc.errors).toHaveLength(2);
  });

  it('treats a JSON-RPC error payload as a failure, not a valid empty result', async () => {
    mockRpc({
      eth_coinbase: { kind: 'rpcError', message: 'the method eth_coinbase does not exist' },
      admin_nodeInfo: { kind: 'result', result: { name: 'XDC/v1.4.6' } },
    });

    const res = await GET(authed());
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.rpc.status).toBe('partial');
    expect(data.rpc.errors[0].method).toBe('eth_coinbase');
    expect(data.rpc.errors[0].error).toContain('eth_coinbase');
  });
});
