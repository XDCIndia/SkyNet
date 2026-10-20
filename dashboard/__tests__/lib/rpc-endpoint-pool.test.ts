import { describe, it, expect, vi } from 'vitest';
import {
  parseUrlList,
  rankEndpoints,
  pickEndpoint,
  redactUrl,
  withFailover,
  type PoolHealth,
} from '@/lib/rpc-endpoint-pool';

const h = (
  endpointUrl: string,
  lastBlockNumber: number | null,
  avgLatencyMs: number | null,
  lastOk: boolean | null = true
): PoolHealth => ({ endpointUrl, lastBlockNumber, avgLatencyMs, lastOk });

describe('parseUrlList', () => {
  it('keeps a single URL unchanged and splits lists, dropping junk/non-http/dupes', () => {
    expect(parseUrlList('https://a.io')).toEqual(['https://a.io']);
    expect(
      parseUrlList(' https://a.io , file:///etc/passwd,nope,https://b.io,https://a.io')
    ).toEqual(['https://a.io', 'https://b.io']);
    expect(parseUrlList(undefined)).toEqual([]);
  });
});

describe('rankEndpoints', () => {
  const urls = ['https://a', 'https://b', 'https://c'];
  it('prefers highest block, then lowest latency', () => {
    expect(
      rankEndpoints(urls, [h('https://a', 100, 50), h('https://b', 105, 300), h('https://c', 105, 100)])
    ).toEqual(['https://c', 'https://b', 'https://a']);
  });
  it('ties keep config order; no health keeps config order', () => {
    expect(
      rankEndpoints(urls, [h('https://a', 5, 10), h('https://b', 5, 10), h('https://c', 5, 10)])
    ).toEqual(urls);
    expect(rankEndpoints(urls, [])).toEqual(urls);
  });
  it('ranks failed probes last and skips open breakers', () => {
    expect(rankEndpoints(urls, [h('https://a', 999, 1, false), h('https://b', 1, 1)])).toEqual([
      'https://b',
      'https://c',
      'https://a',
    ]);
    expect(rankEndpoints(urls, [], (u) => u === 'https://a')).toEqual(['https://b', 'https://c']);
  });
  it('all down: pickEndpoint returns null', () => {
    expect(pickEndpoint(urls, [], () => true)).toBeNull();
  });
});

describe('redactUrl', () => {
  it('strips credentials, path keys and query', () => {
    expect(redactUrl('https://user:pw@rpc.io/v3/SECRETKEY?x=1')).toBe('https://rpc.io/…');
    expect(redactUrl('https://rpc.io')).toBe('https://rpc.io');
  });
});

describe('withFailover', () => {
  it('fails over, then errors only when all fail', async () => {
    const f = vi.fn(async (u: string) => {
      if (u !== 'https://b') throw new Error('x');
      return 'ok';
    });
    expect(await withFailover(['https://a', 'https://b'], f, { health: [] })).toBe('ok');
    await expect(withFailover(['https://a', 'https://c'], f, { health: [] })).rejects.toThrow(
      /all endpoints failed/
    );
  });
  it('single URL rethrows its own error', async () => {
    await expect(
      withFailover(['https://a'], async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
  });
});

describe('rpcCallForChain', () => {
  it('retries on the next endpoint when the first fails', async () => {
    vi.resetModules();
    process.env.XDC_RPC_URL = 'https://fail-a.test,https://ok-b.test';
    const { rpcCallForChain, rpcUrlForChain } = await import('@/lib/rpc');
    expect(rpcUrlForChain(50)).toBe('https://fail-a.test');
    const fetchImpl = vi.fn(async (url: unknown) => {
      if (String(url).includes('fail-a')) throw new Error('ECONNREFUSED');
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x10' }));
    });
    expect(await rpcCallForChain(50, 'eth_blockNumber', [], { fetchImpl: fetchImpl as never })).toBe('0x10');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
