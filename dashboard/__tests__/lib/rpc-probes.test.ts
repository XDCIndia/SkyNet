import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  probeEndpoint,
  probeTcpPort,
  probeHttpKeyword,
  runProbeCycle,
  aggregateProbeRows,
  mergeWithConfiguredEndpoints,
  percentile,
  parseHexBlockNumber,
  getProbeEndpoints,
  getProbeRegion,
  getProbeMethods,
  getTcpChecks,
  getKeywordChecks,
  DEFAULT_RPC_ENDPOINTS,
  DEFAULT_PROBE_METHODS,
  TCP_CHECK_METHOD,
  KEYWORD_CHECK_METHOD,
  type ProbeRow,
} from '@/lib/rpc-probes';

const mockFetch = vi.fn();
global.fetch = mockFetch;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('getProbeEndpoints', () => {
  const ORIGINAL = { ...process.env };

  beforeEach(() => {
    process.env = { ...ORIGINAL };
    delete process.env.RPC_PROBE_ENDPOINTS;
  });

  afterEach(() => {
    process.env = ORIGINAL;
  });

  it('includes the known public defaults', () => {
    const endpoints = getProbeEndpoints();
    for (const url of DEFAULT_RPC_ENDPOINTS) {
      expect(endpoints).toContain(url);
    }
  });

  it('prepends RPC_PROBE_ENDPOINTS and dedupes', () => {
    process.env.RPC_PROBE_ENDPOINTS =
      'https://custom-rpc.example.com, https://rpc.xdc.org, ,notaurl';
    const endpoints = getProbeEndpoints();
    expect(endpoints[0]).toBe('https://custom-rpc.example.com');
    // duplicate default only appears once
    expect(endpoints.filter((e) => e === 'https://rpc.xdc.org')).toHaveLength(1);
    // malformed entry dropped
    expect(endpoints).not.toContain('notaurl');
  });
});

describe('getProbeRegion', () => {
  const ORIGINAL = { ...process.env };

  afterEach(() => {
    process.env = ORIGINAL;
  });

  it('defaults to local', () => {
    delete process.env.RPC_PROBE_REGION;
    expect(getProbeRegion()).toBe('local');
  });

  it('honours RPC_PROBE_REGION', () => {
    process.env.RPC_PROBE_REGION = 'ap-southeast-1';
    expect(getProbeRegion()).toBe('ap-southeast-1');
  });
});

describe('getProbeMethods (#702)', () => {
  const ORIGINAL = { ...process.env };

  beforeEach(() => {
    process.env = { ...ORIGINAL };
    delete process.env.RPC_PROBE_METHODS;
  });

  afterEach(() => {
    process.env = ORIGINAL;
  });

  it('defaults to the built-in method set', () => {
    expect(getProbeMethods()).toEqual(DEFAULT_PROBE_METHODS);
    expect(getProbeMethods()[0]!.method).toBe('eth_blockNumber');
  });

  it('honours RPC_PROBE_METHODS, dedupes and drops malformed entries', () => {
    process.env.RPC_PROBE_METHODS = 'eth_chainId, net_version, eth_chainId, ;DROP, ';
    const methods = getProbeMethods();
    expect(methods.map((m) => m.method)).toEqual(['eth_chainId', 'net_version']);
  });

  it('falls back to defaults when every override is malformed', () => {
    process.env.RPC_PROBE_METHODS = ';;;';
    expect(getProbeMethods()).toEqual(DEFAULT_PROBE_METHODS);
  });
});

describe('parseHexBlockNumber', () => {
  it('parses valid hex quantities', () => {
    expect(parseHexBlockNumber('0x0')).toBe(0);
    expect(parseHexBlockNumber('0x10')).toBe(16);
    expect(parseHexBlockNumber('0xABCDEF')).toBe(0xabcdef);
  });

  it('rejects hostile / malformed values', () => {
    expect(parseHexBlockNumber('123')).toBeNull();
    expect(parseHexBlockNumber('0xZZ')).toBeNull();
    expect(parseHexBlockNumber('0x')).toBeNull();
    expect(parseHexBlockNumber(42)).toBeNull();
    expect(parseHexBlockNumber(null)).toBeNull();
    expect(parseHexBlockNumber('<script>alert(1)</script>')).toBeNull();
  });
});

describe('percentile', () => {
  it('returns null for empty input', () => {
    expect(percentile([], 50)).toBeNull();
  });

  it('computes nearest-rank percentiles', () => {
    const sorted = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    expect(percentile(sorted, 50)).toBe(50);
    expect(percentile(sorted, 95)).toBe(100);
    expect(percentile(sorted, 99)).toBe(100);
    expect(percentile(sorted, 0)).toBe(10);
    expect(percentile(sorted, 100)).toBe(100);
  });

  it('handles single-element input', () => {
    expect(percentile([42], 50)).toBe(42);
    expect(percentile([42], 99)).toBe(42);
  });
});

describe('probeEndpoint', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reports ok with latency and block number on success', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ jsonrpc: '2.0', id: 1, result: '0x10' }));

    const result = await probeEndpoint('https://rpc.xdc.org', 'local', mockFetch);

    expect(result.ok).toBe(true);
    expect(result.blockNumber).toBe(16);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.error).toBeNull();
    expect(result.method).toBe('eth_blockNumber');

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://rpc.xdc.org');
    expect(JSON.parse((init as RequestInit).body as string)).toMatchObject({
      method: 'eth_blockNumber',
      params: [],
    });
  });

  it('reports HTTP errors (e.g. 502/403) without throwing', async () => {
    mockFetch.mockResolvedValueOnce(new Response('Bad Gateway', { status: 502 }));

    const result = await probeEndpoint('https://broken.example.com', 'local', mockFetch);

    expect(result.ok).toBe(false);
    expect(result.error).toBe('HTTP 502');
    expect(result.blockNumber).toBeNull();
    expect(result.latencyMs).not.toBeNull();
  });

  it('reports network failures without throwing', async () => {
    mockFetch.mockRejectedValueOnce(new Error('ECONNREFUSED'));

    const result = await probeEndpoint('https://down.example.com', 'local', mockFetch);

    expect(result.ok).toBe(false);
    expect(result.error).toContain('ECONNREFUSED');
  });

  it('maps aborts to timeout', async () => {
    const err = new Error('The operation was aborted');
    err.name = 'TimeoutError';
    mockFetch.mockRejectedValueOnce(err);

    const result = await probeEndpoint('https://slow.example.com', 'local', mockFetch);

    expect(result.ok).toBe(false);
    expect(result.error).toBe('timeout');
  });

  it('flags JSON-RPC error responses', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'execution reverted' } })
    );

    const result = await probeEndpoint('https://rpc.xdc.org', 'local', mockFetch);

    expect(result.ok).toBe(false);
    expect(result.error).toBe('execution reverted');
  });

  it('flags malformed block numbers from hostile endpoints', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse({ jsonrpc: '2.0', id: 1, result: '<script>alert(1)</script>' })
    );

    const result = await probeEndpoint('https://evil.example.com', 'local', mockFetch);

    expect(result.ok).toBe(false);
    expect(result.error).toBe('invalid_block_number');
    expect(result.blockNumber).toBeNull();
  });

  it('probes arbitrary methods without block-number validation (#702)', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ jsonrpc: '2.0', id: 1, result: '0x32' }));

    const result = await probeEndpoint('https://rpc.xdc.org', 'local', mockFetch, 10_000, {
      method: 'eth_chainId',
      params: [],
    });

    expect(result.ok).toBe(true);
    expect(result.method).toBe('eth_chainId');
    expect(result.blockNumber).toBeNull();

    const [, init] = mockFetch.mock.calls[0];
    expect(JSON.parse((init as RequestInit).body as string)).toMatchObject({
      method: 'eth_chainId',
      params: [],
    });
  });

  it('flags non-blockNumber responses with a missing result (#702)', async () => {
    mockFetch.mockResolvedValueOnce(jsonResponse({ jsonrpc: '2.0', id: 1 }));

    const result = await probeEndpoint('https://rpc.xdc.org', 'local', mockFetch, 10_000, {
      method: 'eth_syncing',
      params: [],
    });

    expect(result.ok).toBe(false);
    expect(result.error).toBe('missing_result');
  });
});

describe('runProbeCycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockReset(); // clearAllMocks keeps leftover implementations
    process.env.RPC_PROBE_ENDPOINTS = 'https://a.example.com,https://b.example.com';
  });

  afterEach(() => {
    delete process.env.RPC_PROBE_ENDPOINTS;
    delete process.env.RPC_PROBE_METHODS;
  });

  it('probes every endpoint with every configured method (#702)', async () => {
    process.env.RPC_PROBE_METHODS = 'eth_blockNumber,eth_chainId';
    mockFetch.mockImplementation(async () =>
      jsonResponse({ jsonrpc: '2.0', id: 1, result: '0x64' })
    );

    const queryFn = vi.fn().mockResolvedValue([]);
    const results = await runProbeCycle({ queryFn, fetchImpl: mockFetch });

    expect(results).toHaveLength(getProbeEndpoints().length * 2);
    expect(new Set(results.map((r) => r.method))).toEqual(
      new Set(['eth_blockNumber', 'eth_chainId'])
    );
    expect(queryFn).toHaveBeenCalledTimes(results.length);
    // method name is persisted per row (3rd INSERT parameter)
    expect(queryFn.mock.calls[0][1][2]).toBe('eth_blockNumber');
  });

  it('probes every endpoint and persists one row per probe', async () => {
    mockFetch.mockImplementation(async (url: any) => {
      if (String(url).includes('a.example')) {
        return jsonResponse({ jsonrpc: '2.0', id: 1, result: '0x64' });
      }
      return new Response('Forbidden', { status: 403 });
    });

    const queryFn = vi.fn().mockResolvedValue([]);
    const results = await runProbeCycle({ queryFn, fetchImpl: mockFetch });

    // 2 env endpoints + XDC_RPC_URL default (new.xdcrpc.com) + 2 remaining defaults
    expect(results.length).toBeGreaterThanOrEqual(4);
    const a = results.find((r) => r.endpointUrl === 'https://a.example.com')!;
    const b = results.find((r) => r.endpointUrl === 'https://b.example.com')!;
    expect(a.ok).toBe(true);
    expect(a.blockNumber).toBe(100);
    expect(b.ok).toBe(false);
    expect(b.error).toBe('HTTP 403');

    expect(queryFn).toHaveBeenCalledTimes(results.length);
    expect(queryFn.mock.calls[0][0]).toContain('INSERT INTO skynet.rpc_probe_results');
  });

  it('survives persistence failures (table missing)', async () => {
    mockFetch.mockImplementation(async () => jsonResponse({ jsonrpc: '2.0', id: 1, result: '0x1' }));
    const queryFn = vi.fn().mockRejectedValue(new Error('relation "skynet.rpc_probe_results" does not exist'));
    const log = { warn: vi.fn() };

    const results = await runProbeCycle({ queryFn, fetchImpl: mockFetch, log });

    expect(results.every((r) => r.ok)).toBe(true);
    expect(log.warn).toHaveBeenCalled();
  });
});

describe('getTcpChecks (#686)', () => {
  const ORIGINAL = { ...process.env };

  beforeEach(() => {
    process.env = { ...ORIGINAL };
    delete process.env.RPC_PROBE_TCP_CHECKS;
  });

  afterEach(() => {
    process.env = ORIGINAL;
  });

  it('returns empty when not configured', () => {
    expect(getTcpChecks()).toEqual([]);
  });

  it('parses host:port entries and dedupes', () => {
    process.env.RPC_PROBE_TCP_CHECKS = 'rpc.xdc.org:8545, 10.0.0.1:30303, rpc.xdc.org:8545, ';
    expect(getTcpChecks()).toEqual([
      { host: 'rpc.xdc.org', port: 8545 },
      { host: '10.0.0.1', port: 30303 },
    ]);
  });

  it('drops malformed entries', () => {
    process.env.RPC_PROBE_TCP_CHECKS = 'noport, host:notaport, host:0, host:70000, bad host:8545, :8545';
    expect(getTcpChecks()).toEqual([]);
  });
});

describe('getKeywordChecks (#686)', () => {
  const ORIGINAL = { ...process.env };

  beforeEach(() => {
    process.env = { ...ORIGINAL };
    delete process.env.RPC_PROBE_KEYWORD_CHECKS;
  });

  afterEach(() => {
    process.env = ORIGINAL;
  });

  it('returns empty when not configured', () => {
    expect(getKeywordChecks()).toEqual([]);
  });

  it('parses url|keyword entries including inverted assertions', () => {
    process.env.RPC_PROBE_KEYWORD_CHECKS =
      'https://xdc.org|XDC Network, https://status.example.com|!maintenance';
    expect(getKeywordChecks()).toEqual([
      { url: 'https://xdc.org', keyword: 'XDC Network', mustContain: true },
      { url: 'https://status.example.com', keyword: 'maintenance', mustContain: false },
    ]);
  });

  it('drops malformed entries', () => {
    process.env.RPC_PROBE_KEYWORD_CHECKS =
      'notaurl|kw, https://a.example.com|, |kw, ftp://b.example.com|kw';
    expect(getKeywordChecks()).toEqual([]);
  });

  it('keeps both a contains and a not-contains assertion on the same keyword', () => {
    process.env.RPC_PROBE_KEYWORD_CHECKS =
      'https://a.example.com|ok, https://a.example.com|!ok';
    expect(getKeywordChecks()).toHaveLength(2);
  });
});

describe('probeTcpPort (#686)', () => {
  it('reports ok with latency when the connection succeeds', async () => {
    const connect = vi.fn().mockResolvedValue(undefined);

    const result = await probeTcpPort({ host: 'rpc.xdc.org', port: 8545 }, 'local', connect);

    expect(result.ok).toBe(true);
    expect(result.error).toBeNull();
    expect(result.method).toBe(TCP_CHECK_METHOD);
    expect(result.endpointUrl).toBe('rpc.xdc.org:8545');
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(connect).toHaveBeenCalledWith(
      expect.objectContaining({ host: 'rpc.xdc.org', port: 8545 })
    );
  });

  it('reports connection failures without throwing', async () => {
    const err = new Error('connect ECONNREFUSED');
    (err as any).code = 'ECONNREFUSED';
    const connect = vi.fn().mockRejectedValue(err);

    const result = await probeTcpPort({ host: '10.0.0.1', port: 30303 }, 'local', connect);

    expect(result.ok).toBe(false);
    expect(result.error).toBe('ECONNREFUSED');
    expect(result.latencyMs).not.toBeNull();
  });

  it('reports dialer timeouts', async () => {
    const connect = vi.fn().mockRejectedValue(new Error('timeout'));

    const result = await probeTcpPort({ host: '10.0.0.1', port: 30303 }, 'local', connect);

    expect(result.ok).toBe(false);
    expect(result.error).toBe('timeout');
  });
});

describe('probeHttpKeyword (#686)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('passes when the body contains the keyword', async () => {
    mockFetch.mockResolvedValueOnce(new Response('Welcome to the XDC Network', { status: 200 }));

    const result = await probeHttpKeyword(
      { url: 'https://xdc.org', keyword: 'XDC Network', mustContain: true },
      'local',
      mockFetch
    );

    expect(result.ok).toBe(true);
    expect(result.error).toBeNull();
    expect(result.method).toBe(KEYWORD_CHECK_METHOD);
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it('fails with keyword_missing when the substring is absent', async () => {
    mockFetch.mockResolvedValueOnce(new Response('hello world', { status: 200 }));

    const result = await probeHttpKeyword(
      { url: 'https://xdc.org', keyword: 'XDC Network', mustContain: true },
      'local',
      mockFetch
    );

    expect(result.ok).toBe(false);
    expect(result.error).toBe('keyword_missing');
  });

  it('fails with keyword_present for inverted assertions', async () => {
    mockFetch.mockResolvedValueOnce(new Response('under maintenance', { status: 200 }));

    const result = await probeHttpKeyword(
      { url: 'https://status.example.com', keyword: 'maintenance', mustContain: false },
      'local',
      mockFetch
    );

    expect(result.ok).toBe(false);
    expect(result.error).toBe('keyword_present');
  });

  it('reports HTTP errors before asserting on the body', async () => {
    mockFetch.mockResolvedValueOnce(new Response('XDC Network', { status: 503 }));

    const result = await probeHttpKeyword(
      { url: 'https://xdc.org', keyword: 'XDC Network', mustContain: true },
      'local',
      mockFetch
    );

    expect(result.ok).toBe(false);
    expect(result.error).toBe('HTTP 503');
  });

  it('reports network failures without throwing', async () => {
    mockFetch.mockRejectedValueOnce(new Error('ENOTFOUND'));

    const result = await probeHttpKeyword(
      { url: 'https://down.example.com', keyword: 'x', mustContain: true },
      'local',
      mockFetch
    );

    expect(result.ok).toBe(false);
    expect(result.error).toContain('ENOTFOUND');
  });
});

describe('runProbeCycle — TCP + keyword wiring (#686)', () => {
  const ORIGINAL = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockReset();
    process.env = { ...ORIGINAL };
    process.env.RPC_PROBE_ENDPOINTS = 'https://a.example.com';
    process.env.RPC_PROBE_METHODS = 'eth_blockNumber';
    process.env.RPC_PROBE_TCP_CHECKS = 'rpc.xdc.org:8545, 10.0.0.1:30303';
    process.env.RPC_PROBE_KEYWORD_CHECKS = 'https://xdc.org|XDC Network';
  });

  afterEach(() => {
    process.env = ORIGINAL;
  });

  it('runs TCP and keyword checks on the probe schedule and persists rows', async () => {
    mockFetch.mockImplementation(async (url: any) => {
      if (String(url) === 'https://xdc.org') {
        return new Response('Welcome to the XDC Network', { status: 200 });
      }
      return jsonResponse({ jsonrpc: '2.0', id: 1, result: '0x64' });
    });
    const tcpConnectImpl = vi.fn(async ({ host }: { host: string }) => {
      if (host === '10.0.0.1') {
        const err = new Error('connect ECONNREFUSED');
        (err as any).code = 'ECONNREFUSED';
        throw err;
      }
    });
    const queryFn = vi.fn().mockResolvedValue([]);

    const results = await runProbeCycle({ queryFn, fetchImpl: mockFetch, tcpConnectImpl });

    const tcp = results.filter((r) => r.method === TCP_CHECK_METHOD);
    const keyword = results.filter((r) => r.method === KEYWORD_CHECK_METHOD);
    expect(tcp).toHaveLength(2);
    expect(keyword).toHaveLength(1);
    expect(tcp.find((r) => r.endpointUrl === 'rpc.xdc.org:8545')!.ok).toBe(true);
    expect(tcp.find((r) => r.endpointUrl === '10.0.0.1:30303')!.ok).toBe(false);
    expect(keyword[0]!.ok).toBe(true);

    // one INSERT per result, including the TCP/keyword rows
    const inserts = queryFn.mock.calls.filter(([sql]) =>
      String(sql).includes('INSERT INTO skynet.rpc_probe_results')
    );
    expect(inserts).toHaveLength(results.length);
    expect(inserts.some(([, params]) => (params as any[])[2] === TCP_CHECK_METHOD)).toBe(true);
    expect(inserts.some(([, params]) => (params as any[])[2] === KEYWORD_CHECK_METHOD)).toBe(true);
  });

  it('raises a deduped alert for failing checks and resolves recovered ones', async () => {
    mockFetch.mockImplementation(async (url: any) => {
      if (String(url) === 'https://xdc.org') {
        return new Response('Welcome to the XDC Network', { status: 200 });
      }
      return jsonResponse({ jsonrpc: '2.0', id: 1, result: '0x64' });
    });
    const tcpConnectImpl = vi.fn(async ({ host }: { host: string }) => {
      if (host === '10.0.0.1') throw new Error('timeout');
    });
    const queryFn = vi.fn().mockResolvedValue([]);

    await runProbeCycle({ queryFn, fetchImpl: mockFetch, tcpConnectImpl });

    // failing TCP check → critical alert upsert with a stable fingerprint
    const upserts = queryFn.mock.calls.filter(([sql]) =>
      String(sql).includes('INSERT INTO skynet.alerts')
    );
    expect(upserts).toHaveLength(1);
    expect(upserts[0]![1]).toEqual([
      'critical',
      'TCP port unreachable: 10.0.0.1:30303',
      expect.stringContaining('timeout'),
      `synthetic-check-${TCP_CHECK_METHOD}-10.0.0.1:30303`,
    ]);

    // passing TCP + keyword checks → resolve any previously active alert
    const resolves = queryFn.mock.calls.filter(([sql]) =>
      String(sql).includes("SET status = 'resolved'")
    );
    expect(resolves.map(([, params]) => (params as any[])[0])).toEqual(
      expect.arrayContaining([
        `synthetic-check-${TCP_CHECK_METHOD}-rpc.xdc.org:8545`,
        `synthetic-check-${KEYWORD_CHECK_METHOD}-https://xdc.org`,
      ])
    );
  });

  it('raises a warning alert when a keyword assertion fails', async () => {
    mockFetch.mockImplementation(async (url: any) => {
      if (String(url) === 'https://xdc.org') {
        return new Response('nothing relevant here', { status: 200 });
      }
      return jsonResponse({ jsonrpc: '2.0', id: 1, result: '0x64' });
    });
    const tcpConnectImpl = vi.fn().mockResolvedValue(undefined);
    const queryFn = vi.fn().mockResolvedValue([]);

    await runProbeCycle({ queryFn, fetchImpl: mockFetch, tcpConnectImpl });

    const upserts = queryFn.mock.calls.filter(([sql]) =>
      String(sql).includes('INSERT INTO skynet.alerts')
    );
    expect(upserts).toHaveLength(1);
    expect(upserts[0]![1]).toEqual([
      'warning',
      'Keyword assertion failed: https://xdc.org',
      expect.stringContaining('keyword_missing'),
      `synthetic-check-${KEYWORD_CHECK_METHOD}-https://xdc.org`,
    ]);
  });

  it('survives alert persistence failures without crashing the cycle', async () => {
    mockFetch.mockImplementation(async (url: any) => {
      if (String(url) === 'https://xdc.org') {
        return new Response('Welcome to the XDC Network', { status: 200 });
      }
      return jsonResponse({ jsonrpc: '2.0', id: 1, result: '0x64' });
    });
    const tcpConnectImpl = vi.fn().mockResolvedValue(undefined);
    const queryFn = vi.fn().mockImplementation(async (sql: string) => {
      if (String(sql).includes('skynet.alerts')) {
        throw new Error('relation "skynet.alerts" does not exist');
      }
      return [];
    });
    const log = { warn: vi.fn() };

    const results = await runProbeCycle({ queryFn, fetchImpl: mockFetch, tcpConnectImpl, log });

    expect(results.some((r) => r.method === TCP_CHECK_METHOD)).toBe(true);
    expect(log.warn).toHaveBeenCalled();
  });
});

describe('aggregateProbeRows', () => {
  const row = (over: Partial<ProbeRow>): ProbeRow => ({
    endpoint_url: 'https://rpc.xdc.org',
    region: 'local',
    method: 'eth_blockNumber',
    ts: new Date('2026-07-26T00:00:00Z'),
    latency_ms: 100,
    ok: true,
    error: null,
    block_number: 1000,
    ...over,
  });

  it('computes uptime and latency percentiles per endpoint+region', () => {
    const rows: ProbeRow[] = [
      row({ ts: new Date('2026-07-26T00:00:00Z'), latency_ms: 100 }),
      row({ ts: new Date('2026-07-26T00:01:00Z'), latency_ms: 200 }),
      row({ ts: new Date('2026-07-26T00:02:00Z'), latency_ms: 300 }),
      row({ ts: new Date('2026-07-26T00:03:00Z'), ok: false, latency_ms: null, error: 'HTTP 502', block_number: null }),
    ];

    const [agg] = aggregateProbeRows(rows);
    expect(agg).toBeDefined();
    if (!agg) return;

    expect(agg.available).toBe(true);
    expect(agg.total).toBe(4);
    expect(agg.okCount).toBe(3);
    expect(agg.uptimePct).toBe(75);
    expect(agg.avgLatencyMs).toBe(200);
    expect(agg.p50LatencyMs).toBe(200);
    expect(agg.p95LatencyMs).toBe(300);
    expect(agg.p99LatencyMs).toBe(300);
    // most recent row is the failure
    expect(agg.lastOk).toBe(false);
    expect(agg.lastError).toBe('HTTP 502');
    expect(agg.lastProbeAt).toBe('2026-07-26T00:03:00.000Z');
  });

  it('keeps regions separate', () => {
    const rows: ProbeRow[] = [
      row({ region: 'local', latency_ms: 100 }),
      row({ region: 'us-east-1', latency_ms: 300 }),
    ];

    const aggs = aggregateProbeRows(rows);

    expect(aggs).toHaveLength(2);
    expect(aggs.find((a) => a.region === 'local')!.p50LatencyMs).toBe(100);
    expect(aggs.find((a) => a.region === 'us-east-1')!.p50LatencyMs).toBe(300);
  });

  it('returns empty for no rows', () => {
    expect(aggregateProbeRows([])).toEqual([]);
  });
});

describe('mergeWithConfiguredEndpoints', () => {
  it('marks endpoints without data as probe-unavailable', () => {
    const merged = mergeWithConfiguredEndpoints(
      [],
      ['https://rpc.xdc.org', 'https://new.xdcrpc.com'],
      'local'
    );

    expect(merged).toHaveLength(2);
    for (const m of merged) {
      expect(m.available).toBe(false);
      expect(m.uptimePct).toBeNull();
      expect(m.p50LatencyMs).toBeNull();
    }
  });

  it('does not duplicate endpoints that already have data', () => {
    const aggs = aggregateProbeRows([
      {
        endpoint_url: 'https://rpc.xdc.org',
        region: 'local',
        method: 'eth_blockNumber',
        ts: new Date(),
        latency_ms: 50,
        ok: true,
        error: null,
        block_number: 5,
      },
    ]);

    const merged = mergeWithConfiguredEndpoints(aggs, ['https://rpc.xdc.org'], 'local');

    expect(merged).toHaveLength(1);
    expect(merged[0]!.available).toBe(true);
    expect(merged[0]!.p50LatencyMs).toBe(50);
  });
});
