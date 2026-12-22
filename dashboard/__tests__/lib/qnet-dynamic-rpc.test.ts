import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { dynamicRpcUrl, probeGateway, isGatewayChainId, _resetGatewayProbeCache, isKnownChainId } from '@/lib/chains';
import { rpcUrlForChain } from '@/lib/contract-watches';
import { chainSpecificRpcUrl } from '@/lib/rpc';
import { defaultIndexedChainIds } from '@/lib/chain-indexer';

/** Fake gateway: answers eth_chainId for `served` ids, "unknown chain id" otherwise. */
const gateway = (served: number[]) => vi.fn(async (url: string) => {
  const id = Number(String(url).split('/').pop());
  return { ok: true, json: async () => (served.includes(id) ? { result: '0x' + id.toString(16) } : { error: { message: 'unknown chain id' } }) };
}) as unknown as typeof fetch;

beforeEach(() => { _resetGatewayProbeCache(); vi.stubGlobal('fetch', gateway([5150])); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('QNet dynamic RPC (https://rpc.xone.sh/<id>)', () => {
  it('range 5051-5099 always; others only once the probe confirms; never 50/51', async () => {
    expect(dynamicRpcUrl(5052)).toBe('https://rpc.xone.sh/5052');
    expect(dynamicRpcUrl(5099)).toBe('https://rpc.xone.sh/5099');
    expect(dynamicRpcUrl(50)).toBeNull();
    expect(dynamicRpcUrl(5150)).toBeNull(); // not probed yet
    await probeGateway(5150);
    await probeGateway(5200);
    expect(dynamicRpcUrl(5150)).toBe('https://rpc.xone.sh/5150');
    expect(dynamicRpcUrl(5200)).toBeNull();
    expect(await probeGateway(50, gateway([50]))).toBe(false);
    expect(isGatewayChainId(51)).toBe(false);
  });
  it('is used when a QNet chain has no configured RPC', () => {
    expect(rpcUrlForChain(5052)).toBe('https://rpc.xone.sh/5052');
    expect(chainSpecificRpcUrl(5077)).toBe('https://rpc.xone.sh/5077');
  });
});

describe('probeGateway cache', () => {
  it('caches a hit for ~1 h and a miss for ~10 min', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const f = gateway([5150]);
    expect(await probeGateway(5150, f)).toBe(true);
    expect(await probeGateway(7000, f)).toBe(false);
    expect(f).toHaveBeenCalledTimes(2);
    await probeGateway(5150, f); await probeGateway(7000, f);
    expect(f).toHaveBeenCalledTimes(2); // both cached
    vi.advanceTimersByTime(11 * 60_000);
    await probeGateway(5150, f); await probeGateway(7000, f);
    expect(f).toHaveBeenCalledTimes(3); // miss expired, hit still cached
    vi.advanceTimersByTime(50 * 60_000);
    await probeGateway(5150, f);
    expect(f).toHaveBeenCalledTimes(4);
  });
  it('a wrong chain id, an HTTP error, a timeout or a throw is a miss, never an exception', async () => {
    expect(await probeGateway(5150, (async () => ({ ok: true, json: async () => ({ result: '0x1' }) })) as any)).toBe(false);
    _resetGatewayProbeCache();
    expect(await probeGateway(5150, (async () => ({ ok: false })) as any)).toBe(false);
    _resetGatewayProbeCache();
    expect(await probeGateway(5150, (async () => { throw new DOMException('timed out', 'TimeoutError'); }) as any)).toBe(false);
    _resetGatewayProbeCache();
    const hang = vi.fn((_u: string, init: RequestInit) => new Promise((_, rej) => init.signal!.addEventListener('abort', () => rej(init.signal!.reason))));
    vi.useFakeTimers();
    const p = probeGateway(5150, hang as any);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await p).toBe(false);
  });
});

describe('indexer discovery', () => {
  it('adds reporting chains the gateway serves, skips ones it does not', async () => {
    const ids = await defaultIndexedChainIds(async () => ({ rows: [{ chain_id: 5061 }, { chain_id: 5150 }, { chain_id: 7000 }, { chain_id: 51 }] }));
    expect(ids).toEqual(expect.arrayContaining([50, 5061, 5150]));
    expect(ids).not.toContain(7000);
    expect(isGatewayChainId(5150)).toBe(true); // cache filled for the sync checks
    const fallback = await defaultIndexedChainIds(async () => { throw new Error('db down'); });
    expect(fallback).toContain(50);
  });
  it('keeps the range when the probe fails', async () => {
    const ids = await defaultIndexedChainIds(async () => ({ rows: [{ chain_id: 5061 }, { chain_id: 5150 }] }), async () => false);
    expect(ids).toContain(5061);
    expect(ids).not.toContain(5150);
  });
});

describe('isKnownChainId', () => {
  beforeEach(() => _resetGatewayProbeCache());
  const gateway = (served: number[]) => (async (url: string, init: { body: string }) => {
    const id = Number(String(url).split('/').pop());
    return { ok: true, json: async () => ({ result: served.includes(id) ? '0x' + id.toString(16) : '0x1' }) };
  }) as unknown as typeof fetch;
  it('accepts registry chains without a probe', async () => {
    expect(await isKnownChainId(50, gateway([]))).toBe(true);
  });
  it('accepts a chain the gateway serves and refuses one it does not', async () => {
    expect(await isKnownChainId(5150, gateway([5150]))).toBe(true);
    expect(await isKnownChainId(4243, gateway([5150]))).toBe(false);
  });
});
