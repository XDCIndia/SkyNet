/**
 * Tests for issue #754 — RPC load-testing harness core
 * (dashboard/lib/rpc-loadtest.ts) and the versioned scenario repo
 * (benchmarks/scenarios/).
 */

import { describe, it, expect, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  parseScenario,
  buildRequestSchedule,
  resolveParams,
  summarizeSamples,
  runLoadTest,
  validateRunResult,
  toBenchmarkExport,
  runInsertParams,
  rowToStoredRun,
  LOADTEST_SPEC_VERSION,
  LOADTEST_RESULT_VERSION,
  BENCHMARK_EXPORT_VERSION,
  type LoadTestScenario,
  type LoadTestRunResult,
  type RequestSample,
} from '@/lib/rpc-loadtest';

const SCENARIOS_DIR = path.resolve(__dirname, '../../../benchmarks/scenarios');

function makeScenario(overrides: Partial<LoadTestScenario> = {}): LoadTestScenario {
  return {
    specVersion: LOADTEST_SPEC_VERSION,
    scenarioId: 'test-mix',
    version: 1,
    seed: 'test-seed',
    totalRequests: 50,
    concurrency: 4,
    timeoutMs: 1000,
    mix: [
      { method: 'eth_blockNumber', params: [], weight: 3 },
      { method: 'eth_getBalance', params: ['{{fixture:addr}}', 'latest'], weight: 1 },
    ],
    fixtures: { addr: '0x0000000000000000000000000000000000000088' },
    ...overrides,
  };
}

function sample(seq: number, method: string, ok: boolean, latencyMs: number): RequestSample {
  return { seq, method, ok, latencyMs, error: ok ? null : 'boom' };
}

// ─────────────────────────────────────────────────────────────
// parseScenario
// ─────────────────────────────────────────────────────────────

describe('parseScenario (#754)', () => {
  it('accepts a well-formed scenario', () => {
    const parsed = parseScenario(makeScenario() as unknown);
    expect(parsed.valid).toBe(true);
    expect(parsed.errors).toEqual([]);
    expect(parsed.scenario?.scenarioId).toBe('test-mix');
  });

  it('rejects non-object input and wrong specVersion', () => {
    expect(parseScenario(null).valid).toBe(false);
    expect(parseScenario('x').valid).toBe(false);
    const parsed = parseScenario({ ...makeScenario(), specVersion: 'v2' });
    expect(parsed.valid).toBe(false);
    expect(parsed.errors.join(' ')).toContain('specVersion');
  });

  it('enforces the guardrails', () => {
    const base = makeScenario() as unknown as Record<string, unknown>;
    expect(parseScenario({ ...base, totalRequests: 0 }).valid).toBe(false);
    expect(parseScenario({ ...base, totalRequests: 100_001 }).valid).toBe(false);
    expect(parseScenario({ ...base, concurrency: 0 }).valid).toBe(false);
    expect(parseScenario({ ...base, concurrency: 257 }).valid).toBe(false);
    expect(parseScenario({ ...base, seed: '' }).valid).toBe(false);
    expect(parseScenario({ ...base, scenarioId: 'Bad Slug!' }).valid).toBe(false);
    expect(parseScenario({ ...base, version: 0 }).valid).toBe(false);
  });

  it('rejects an empty mix and invalid mix entries', () => {
    const base = makeScenario() as unknown as Record<string, unknown>;
    expect(parseScenario({ ...base, mix: [] }).valid).toBe(false);
    expect(
      parseScenario({ ...base, mix: [{ method: 'bad method!', params: [], weight: 1 }] }).valid
    ).toBe(false);
    expect(
      parseScenario({ ...base, mix: [{ method: 'eth_blockNumber', params: [], weight: 0 }] }).valid
    ).toBe(false);
  });

  it('rejects references to unknown fixtures, including nested ones', () => {
    const base = makeScenario() as unknown as Record<string, unknown>;
    const shallow = parseScenario({
      ...base,
      mix: [{ method: 'eth_getBalance', params: ['{{fixture:nope}}', 'latest'], weight: 1 }],
    });
    expect(shallow.valid).toBe(false);
    expect(shallow.errors.join(' ')).toContain('nope');

    const nested = parseScenario({
      ...base,
      mix: [
        {
          method: 'eth_getLogs',
          params: [{ fromBlock: '{{fixture:missing}}' }],
          weight: 1,
        },
      ],
    });
    expect(nested.valid).toBe(false);
  });

  it('collects multiple errors at once and never throws', () => {
    const parsed = parseScenario({ specVersion: 'nope', mix: 'nope' });
    expect(parsed.valid).toBe(false);
    expect(parsed.errors.length).toBeGreaterThan(2);
  });
});

// ─────────────────────────────────────────────────────────────
// Deterministic schedule
// ─────────────────────────────────────────────────────────────

describe('buildRequestSchedule (#754)', () => {
  it('is a pure function of the scenario (bit-for-bit reproducible)', () => {
    const scenario = makeScenario({ totalRequests: 200 });
    const a = buildRequestSchedule(scenario);
    const b = buildRequestSchedule(makeScenario({ totalRequests: 200 }));
    expect(a).toEqual(b);
    expect(a).toHaveLength(200);
    expect(a.map((s) => s.seq)).toEqual([...Array(200).keys()]);
  });

  it('changes with the seed, scenario id and version', () => {
    const base = makeScenario({ totalRequests: 100 });
    const reference = buildRequestSchedule(base).map((s) => s.method);
    expect(buildRequestSchedule(makeScenario({ totalRequests: 100, seed: 'other' })).map((s) => s.method)).not.toEqual(reference);
    expect(buildRequestSchedule(makeScenario({ totalRequests: 100, version: 2 })).map((s) => s.method)).not.toEqual(reference);
  });

  it('samples only mix methods, biased by weight', () => {
    const scenario = makeScenario({ totalRequests: 1000 });
    const schedule = buildRequestSchedule(scenario);
    const counts = new Map<string, number>();
    for (const s of schedule) counts.set(s.method, (counts.get(s.method) ?? 0) + 1);
    // weight 3:1 → the heavy method must clearly dominate
    expect(counts.get('eth_blockNumber')!).toBeGreaterThan(counts.get('eth_getBalance')! * 2);
    expect([...counts.keys()].sort()).toEqual(['eth_blockNumber', 'eth_getBalance']);
  });

  it('substitutes fixtures into params, including nested objects', () => {
    const entry = {
      method: 'eth_getLogs',
      params: [{ fromBlock: '{{fixture:blockNumber}}', toBlock: '{{fixture:blockNumber}}' }],
      weight: 1,
    };
    expect(resolveParams(entry, { blockNumber: '0x10' })).toEqual([
      { fromBlock: '0x10', toBlock: '0x10' },
    ]);

    const scenario = makeScenario();
    const schedule = buildRequestSchedule(scenario);
    for (const s of schedule) {
      expect(JSON.stringify(s.params)).not.toContain('{{fixture:');
      if (s.method === 'eth_getBalance') {
        expect(s.params[0]).toBe('0x0000000000000000000000000000000000000088');
      }
    }
  });
});

// ─────────────────────────────────────────────────────────────
// summarizeSamples
// ─────────────────────────────────────────────────────────────

describe('summarizeSamples (#754)', () => {
  it('returns nulls for an empty sample set', () => {
    const s = summarizeSamples([]);
    expect(s.count).toBe(0);
    expect(s.errorRatePct).toBeNull();
    expect(s.latencyP50Ms).toBeNull();
  });

  it('computes counts, error rate and percentiles over ok samples', () => {
    const samples = [
      sample(0, 'm', true, 10),
      sample(1, 'm', true, 20),
      sample(2, 'm', true, 30),
      sample(3, 'm', false, 9999),
    ];
    const s = summarizeSamples(samples);
    expect(s.count).toBe(4);
    expect(s.okCount).toBe(3);
    expect(s.errorCount).toBe(1);
    expect(s.errorRatePct).toBe(25);
    expect(s.latencyMinMs).toBe(10);
    expect(s.latencyMaxMs).toBe(30); // failed samples excluded from latency stats
    expect(s.latencyMeanMs).toBe(20);
    expect(s.latencyP50Ms).toBe(20);
  });
});

// ─────────────────────────────────────────────────────────────
// runLoadTest
// ─────────────────────────────────────────────────────────────

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('runLoadTest (#754)', () => {
  it('executes the deterministic schedule with a bounded worker pool', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const fetchImpl = vi.fn(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight--;
      return jsonResponse({ jsonrpc: '2.0', id: 1, result: '0x1' });
    });

    const scenario = makeScenario({ totalRequests: 60, concurrency: 5 });
    let clock = 0;
    const result = await runLoadTest({
      scenario,
      endpointUrl: 'https://rpc.example.com',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      nowFn: () => (clock += 5),
    });

    expect(result.resultVersion).toBe(LOADTEST_RESULT_VERSION);
    expect(fetchImpl).toHaveBeenCalledTimes(60);
    expect(maxInFlight).toBeLessThanOrEqual(5);
    expect(result.samples).toHaveLength(60);
    expect(result.overall.count).toBe(60);
    expect(result.overall.okCount).toBe(60);
    expect(result.overall.errorCount).toBe(0);
    expect(result.overall.throughputRps).not.toBeNull();
    expect(result.methods.map((m) => m.method)).toEqual(
      [...new Set(result.methods.map((m) => m.method))].sort()
    );
    expect(result.methods.reduce((a, m) => a + m.count, 0)).toBe(60);
    // requests follow the deterministic schedule order
    expect(result.samples!.map((s) => [s.seq, s.method])).toEqual(
      buildRequestSchedule(scenario).map((s) => [s.seq, s.method])
    );
  });

  it('classifies HTTP errors, RPC errors and missing results', async () => {
    const responses = [
      jsonResponse({ jsonrpc: '2.0', id: 1, error: { message: 'execution reverted' } }),
      jsonResponse({ jsonrpc: '2.0', id: 1, result: null }),
      jsonResponse('not json', 500),
      jsonResponse({ jsonrpc: '2.0', id: 1, result: '0x1' }),
    ];
    let i = 0;
    const fetchImpl = vi.fn(async () => responses[i++ % responses.length]!);

    const scenario = makeScenario({ totalRequests: 4, concurrency: 1, mix: [{ method: 'eth_call', params: [], weight: 1 }] });
    const result = await runLoadTest({
      scenario,
      endpointUrl: 'https://rpc.example.com',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(result.overall.okCount).toBe(1);
    expect(result.overall.errorCount).toBe(3);
    const errors = result.samples!.map((s) => s.error);
    expect(errors).toContain('execution reverted');
    expect(errors).toContain('missing_result');
    expect(errors).toContain('HTTP 500');
  });

  it('never throws when the transport fails', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const scenario = makeScenario({ totalRequests: 3, concurrency: 2 });
    const result = await runLoadTest({
      scenario,
      endpointUrl: 'https://rpc.example.com',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    expect(result.overall.okCount).toBe(0);
    expect(result.samples!.every((s) => s.error === 'ECONNREFUSED')).toBe(true);
    // no successful samples → latency stats are null
    expect(result.overall.latencyP95Ms).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────
// validateRunResult
// ─────────────────────────────────────────────────────────────

function makeRunResult(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const stats = {
    count: 10,
    okCount: 9,
    errorCount: 1,
    errorRatePct: 10,
    latencyMinMs: 5,
    latencyMeanMs: 12.5,
    latencyP50Ms: 11,
    latencyP95Ms: 20,
    latencyP99Ms: 22,
    latencyMaxMs: 25,
  };
  return {
    resultVersion: LOADTEST_RESULT_VERSION,
    scenarioId: 'read-heavy',
    scenarioVersion: 1,
    seed: 'skynet-754-read-heavy-v1',
    endpointUrl: 'https://rpc.xdc.org',
    region: 'eu-west-1',
    startedAt: '2026-07-26T10:00:00.000Z',
    finishedAt: '2026-07-26T10:01:00.000Z',
    durationMs: 60_000,
    totalRequests: 10,
    concurrency: 4,
    overall: { ...stats, throughputRps: 9.99 },
    methods: [{ method: 'eth_blockNumber', ...stats }],
    ...overrides,
  };
}

describe('validateRunResult (#754)', () => {
  it('accepts a well-formed result and defaults region to local', () => {
    const { region: _r, ...noRegion } = makeRunResult();
    const v = validateRunResult(noRegion);
    expect(v.valid).toBe(true);
    expect(v.result?.region).toBe('local');
  });

  it('strips raw samples from the validated result', () => {
    const v = validateRunResult(
      makeRunResult({ samples: [{ seq: 0, method: 'm', ok: true, latencyMs: 1, error: null }] })
    );
    expect(v.valid).toBe(true);
    expect(v.result?.samples).toBeUndefined();
  });

  it('rejects malformed payloads without throwing', () => {
    expect(validateRunResult(null).valid).toBe(false);
    expect(validateRunResult(makeRunResult({ resultVersion: 'v0' })).valid).toBe(false);
    expect(validateRunResult(makeRunResult({ endpointUrl: 'ftp://x' })).valid).toBe(false);
    expect(validateRunResult(makeRunResult({ startedAt: 'not-a-date' })).valid).toBe(false);
    expect(validateRunResult(makeRunResult({ methods: [] })).valid).toBe(false);
    expect(
      validateRunResult(makeRunResult({ overall: { count: 'lots' } })).valid
    ).toBe(false);
    expect(validateRunResult(makeRunResult({ samples: 'yes' })).valid).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────
// Benchmark export + persistence mapping
// ─────────────────────────────────────────────────────────────

describe('toBenchmarkExport (#754)', () => {
  it('flattens overall + per-method metrics into pipeline records', () => {
    const v = validateRunResult(makeRunResult());
    const result = v.result as LoadTestRunResult;
    const exported = toBenchmarkExport(result);

    expect(exported.exportVersion).toBe(BENCHMARK_EXPORT_VERSION);
    const overall = exported.records.filter((r) => r.method === '__all__');
    expect(overall.map((r) => r.metric)).toEqual([
      'throughput_rps',
      'error_rate_pct',
      'latency_mean_ms',
      'latency_p50_ms',
      'latency_p95_ms',
      'latency_p99_ms',
    ]);
    const perMethod = exported.records.filter((r) => r.method === 'eth_blockNumber');
    // per-method rows carry no throughput record
    expect(perMethod.some((r) => r.metric === 'throughput_rps')).toBe(false);
    for (const r of exported.records) {
      expect(r.benchmark).toBe('rpc_loadtest');
      expect(r.scenarioId).toBe('read-heavy');
      expect(r.seed).toBe('skynet-754-read-heavy-v1');
      expect(r.measuredAt).toBe('2026-07-26T10:00:00.000Z');
      expect(Number.isFinite(r.value)).toBe(true);
    }
  });

  it('skips null stats so downstream never sees placeholders', () => {
    const payload = makeRunResult();
    (payload.overall as any).throughputRps = null;
    (payload.methods as any)[0].latencyP99Ms = null;
    const v = validateRunResult(payload);
    expect(v.valid).toBe(true);
    const exported = toBenchmarkExport(v.result!);
    expect(exported.records.some((r) => r.method === '__all__' && r.metric === 'throughput_rps')).toBe(false);
    expect(
      exported.records.some((r) => r.method === 'eth_blockNumber' && r.metric === 'latency_p99_ms')
    ).toBe(false);
  });
});

describe('persistence mapping (#754)', () => {
  it('binds INSERT params in column order with a JSON summary', () => {
    const v = validateRunResult(makeRunResult());
    const params = runInsertParams(v.result!);
    expect(params[0]).toBe('read-heavy'); // scenario_id
    expect(params[1]).toBe(1); // scenario_version
    expect(params[4]).toBe('eu-west-1'); // region
    expect(params[9]).toBe(9); // ok_count
    expect(params[10]).toBe(1); // error_count
    const summary = JSON.parse(params[15] as string);
    expect(summary.overall.count).toBe(10);
    expect(summary.methods[0].method).toBe('eth_blockNumber');
  });

  it('maps DB rows (numeric strings) to the API shape', () => {
    const row = rowToStoredRun({
      id: '7',
      scenario_id: 'read-heavy',
      scenario_version: 1,
      seed: 's',
      endpoint_url: 'https://rpc.xdc.org',
      region: 'local',
      started_at: '2026-07-26T10:00:00.000Z',
      duration_ms: '60000',
      total_requests: '600',
      concurrency: '8',
      ok_count: '590',
      error_count: '10',
      throughput_rps: '9.99',
      latency_p50_ms: '11.00',
      latency_p95_ms: '20.00',
      latency_p99_ms: '22.00',
      summary: { overall: {}, methods: [] },
    });
    expect(row.id).toBe(7);
    expect(row.totalRequests).toBe(600);
    expect(row.throughputRps).toBe(9.99);
    expect(row.startedAt).toBe('2026-07-26T10:00:00.000Z');
  });
});

// ─────────────────────────────────────────────────────────────
// Versioned scenario repo
// ─────────────────────────────────────────────────────────────

describe('benchmarks/scenarios repo (#754)', () => {
  // The scenarios repo is shared with the #756 stress/chaos tools — only
  // rpc-loadtest/v1 documents are checked here.
  const files = fs
    .readdirSync(SCENARIOS_DIR)
    .filter((f) => f.endsWith('.json'))
    .filter((f) => {
      const doc = JSON.parse(fs.readFileSync(path.join(SCENARIOS_DIR, f), 'utf-8'));
      return doc?.specVersion === 'rpc-loadtest/v1';
    })
    .sort();

  it('ships at least two pinned scenarios', () => {
    expect(files.length).toBeGreaterThanOrEqual(2);
  });

  for (const file of files) {
    describe(file, () => {
      const doc = JSON.parse(fs.readFileSync(path.join(SCENARIOS_DIR, file), 'utf-8'));

      it('parses under the rpc-loadtest/v1 spec', () => {
        const parsed = parseScenario(doc);
        expect(parsed.errors).toEqual([]);
        expect(parsed.valid).toBe(true);
      });

      it('is pinned: filename matches scenarioId + version, seed is set', () => {
        expect(file).toBe(`${doc.scenarioId}.v${doc.version}.json`);
        expect(typeof doc.seed).toBe('string');
        expect(doc.seed.length).toBeGreaterThan(0);
      });

      it('produces a reproducible schedule with resolved fixtures', () => {
        const parsed = parseScenario(doc);
        const a = buildRequestSchedule(parsed.scenario!);
        const b = buildRequestSchedule(parsed.scenario!);
        expect(a).toEqual(b);
        expect(a).toHaveLength(doc.totalRequests);
        for (const s of a) {
          expect(JSON.stringify(s.params)).not.toContain('{{fixture:');
        }
      });
    });
  }
});
