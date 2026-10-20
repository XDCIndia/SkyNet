/**
 * #1133: http + kafka (REST proxy) replication sinks. guardedFetch is mocked.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { gunzipSync } from 'zlib';
import crypto from 'crypto';

vi.mock('@/lib/guarded-fetch', () => ({
  guardedFetch: vi.fn(),
}));

import { guardedFetch } from '@/lib/guarded-fetch';
import { getAllCircuitBreakerMetrics } from '@/lib/circuit-breaker';
import {
  assertSinkConfigValid,
  maskSinkConfig,
  deliverToHttp,
  deliverToKafka,
  signSinkBody,
  isValidSinkType,
} from '@/lib/replication-sinks';

const mockFetch = vi.mocked(guardedFetch);
const sleep = vi.fn(async (_ms: number) => {});
const rows = [{ a: 1 }, { a: 2 }];
const res = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  mockFetch.mockReset();
  sleep.mockClear();
});

describe('validation + masking', () => {
  it('accepts http/kafka types', () => {
    expect(isValidSinkType('http')).toBe(true);
    expect(isValidSinkType('kafka')).toBe(true);
  });

  it('rejects private hosts (SSRF) for both sinks', () => {
    expect(() => assertSinkConfigValid('http', { url: 'http://169.254.169.254/x', secret: 's'.repeat(16) })).toThrow();
    expect(() => assertSinkConfigValid('http', { url: 'http://127.0.0.1:9/x', secret: 's'.repeat(16) })).toThrow();
    expect(() => assertSinkConfigValid('kafka', { restProxyUrl: 'http://10.0.0.5:8082', topic: 't' })).toThrow();
  });

  it('validates secret, topic and credential pairing', () => {
    expect(() => assertSinkConfigValid('http', { url: 'https://example.com/hook', secret: 'short' })).toThrow();
    expect(() => assertSinkConfigValid('http', { url: 'ftp://example.com/hook', secret: 's'.repeat(16) })).toThrow();
    expect(() => assertSinkConfigValid('kafka', { restProxyUrl: 'https://example.com', topic: 'bad topic' })).toThrow();
    expect(() => assertSinkConfigValid('kafka', { restProxyUrl: 'https://example.com', topic: 't', username: 'u' })).toThrow();
    expect(() => assertSinkConfigValid('http', { url: 'https://example.com/hook', secret: 's'.repeat(16) })).not.toThrow();
    expect(() =>
      assertSinkConfigValid('kafka', { restProxyUrl: 'https://example.com', topic: 'skynet.events', username: 'u', password: 'p' }),
    ).not.toThrow();
  });

  it('never returns secrets', () => {
    const h = maskSinkConfig('http', { url: 'https://u:pw@example.com/h', secret: 'topsecret-topsecret' });
    expect(JSON.stringify(h)).not.toContain('topsecret');
    expect(JSON.stringify(h)).not.toContain('pw@');
    const k = maskSinkConfig('kafka', { restProxyUrl: 'https://example.com', topic: 't', username: 'u', password: 'hunter2' });
    expect(JSON.stringify(k)).not.toContain('hunter2');
    expect(k.hasPassword).toBe(true);
  });
});

describe('deliverToHttp', () => {
  it('POSTs gzipped NDJSON with an HMAC over the exact body', async () => {
    mockFetch.mockResolvedValueOnce(res(200));
    const secret = 'x'.repeat(20);
    await deliverToHttp({ url: 'https://example.com/hook', secret }, 'network_health', rows, { sleep });
    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe('https://example.com/hook');
    const body = Buffer.from(init!.body as Uint8Array);
    expect(gunzipSync(body).toString()).toBe('{"a":1}\n{"a":2}\n');
    const h = init!.headers as Record<string, string>;
    expect(h['content-encoding']).toBe('gzip');
    expect(h['x-skynet-dataset']).toBe('network_health');
    expect(h['x-skynet-signature']).toBe('sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex'));
    expect(h['x-skynet-signature']).toBe(signSinkBody(body, secret));
  });

  it('retries 5xx with exponential backoff then succeeds', async () => {
    mockFetch.mockResolvedValueOnce(res(503)).mockResolvedValueOnce(res(500)).mockResolvedValueOnce(res(200));
    await deliverToHttp({ url: 'https://retry.example.com/h', secret: 'x'.repeat(20) }, 'network_health', rows, { sleep });
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([500, 1000]);
  });

  it('does not retry a 400', async () => {
    mockFetch.mockResolvedValueOnce(res(400));
    await expect(
      deliverToHttp({ url: 'https://four.example.com/h', secret: 'x'.repeat(20) }, 'network_health', rows, { sleep }),
    ).rejects.toThrow(/400/);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('throws after max attempts and opens the breaker after repeated failures', async () => {
    mockFetch.mockImplementation(async () => res(502));
    const cfg = { url: 'https://down.example.com/h', secret: 'x'.repeat(20) };
    for (let i = 0; i < 5; i++) {
      await expect(deliverToHttp(cfg, 'network_health', rows, { sleep })).rejects.toThrow();
    }
    expect(mockFetch).toHaveBeenCalledTimes(15);
    mockFetch.mockClear();
    await expect(deliverToHttp(cfg, 'network_health', rows, { sleep })).rejects.toThrow(/circuit|open/i);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(Object.keys(getAllCircuitBreakerMetrics()).some((k) => k.startsWith('replication-sink:'))).toBe(true);
  });
});

describe('deliverToKafka (REST proxy)', () => {
  const cfg = { restProxyUrl: 'https://kafka.example.com/', topic: 'skynet.events', username: 'u', password: 'p' };

  it('produces records to /topics/<topic> with basic auth', async () => {
    mockFetch.mockResolvedValueOnce(res(200, { offsets: [{ partition: 0, offset: 1 }] }));
    await deliverToKafka(cfg, 'consensus_health', rows, { sleep });
    const [url, init] = mockFetch.mock.calls[0]!;
    expect(url).toBe('https://kafka.example.com/topics/skynet.events');
    const h = init!.headers as Record<string, string>;
    expect(h['content-type']).toBe('application/vnd.kafka.json.v2+json');
    expect(h.authorization).toBe('Basic ' + Buffer.from('u:p').toString('base64'));
    expect(JSON.parse(init!.body as string).records).toEqual([
      { key: 'consensus_health', value: { a: 1 } },
      { key: 'consensus_health', value: { a: 2 } },
    ]);
  });

  it('fails when the proxy reports a per-record error on a 200', async () => {
    mockFetch.mockResolvedValueOnce(res(200, { offsets: [{ error_code: 50003, error: 'unknown topic' }] }));
    await expect(
      deliverToKafka({ ...cfg, restProxyUrl: 'https://k2.example.com' }, 'consensus_health', rows, { sleep }),
    ).rejects.toThrow(/50003/);
  });
});
