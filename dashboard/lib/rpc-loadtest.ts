/**
 * RPC load-testing harness + benchmark reproducibility (#754).
 *
 * A small, dependency-free load runner core for XDC JSON-RPC endpoints:
 *
 *   - Versioned scenarios (spec `rpc-loadtest/v1`) declare a weighted method
 *     mix, a request count, a concurrency limit, a per-request timeout and a
 *     pinned seed + fixtures (block numbers / tx hashes / addresses). The
 *     same scenario always produces the same request schedule, so results
 *     are comparable across endpoints, clients and time.
 *   - buildRequestSchedule() expands a scenario into a deterministic,
 *     ordered request list using the shared seeded PRNG (#462). The CLI
 *     runner (scripts/rpc-loadtest.mjs) implements the identical algorithm —
 *     see docs/RPC-LOADTESTING.md for the reproducibility spec.
 *   - runLoadTest() executes a schedule against one endpoint with a bounded
 *     worker pool and collects per-request samples (latency / ok / error).
 *   - summarizeSamples() computes the latency/throughput/error aggregates;
 *     toBenchmarkExport() flattens a finished run into metric records for
 *     the external benchmark pipeline.
 *   - Finished runs are ingested into SkyNet via
 *     POST /api/v1/network/loadtests (migration 164, skynet.rpc_loadtest_runs)
 *     after validateRunResult() checks the payload.
 *
 * Everything here is pure/injectable (fetch, clock) so it is unit-testable
 * without a live endpoint or database.
 */

import { percentile } from './rpc-probes';
import { seededRandom } from './seeded-random';

// ─────────────────────────────────────────────────────────────
// Spec / result versioning
// ─────────────────────────────────────────────────────────────

/** Scenario spec version — bump when the scenario schema changes. */
export const LOADTEST_SPEC_VERSION = 'rpc-loadtest/v1';
/** Run-result schema version emitted by runners and accepted by ingestion. */
export const LOADTEST_RESULT_VERSION = 'rpc-loadtest-result/v1';
/** Flat metric-record export format consumed by the benchmark pipeline. */
export const BENCHMARK_EXPORT_VERSION = 'skynet-benchmark-export/v1';

// Guardrails so a hostile or fat-fingered scenario cannot wedge the runner.
export const MAX_TOTAL_REQUESTS = 100_000;
export const MAX_CONCURRENCY = 256;
export const MAX_MIX_ENTRIES = 32;
export const MAX_METHODS_IN_RESULT = 64;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const MIN_TIMEOUT_MS = 100;
export const MAX_TIMEOUT_MS = 120_000;

const METHOD_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
const SCENARIO_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const FIXTURE_REF_RE = /^\{\{fixture:([a-zA-Z0-9_-]{1,64})\}\}$/;

// ─────────────────────────────────────────────────────────────
// Scenario types
// ─────────────────────────────────────────────────────────────

/** One weighted entry of a scenario's request mix. */
export interface ScenarioMixEntry {
  /** JSON-RPC method name, e.g. eth_getBlockByNumber. */
  method: string;
  /**
   * JSON-RPC params. A string param of the form "{{fixture:name}}" is
   * substituted from the scenario's pinned fixtures at schedule-build time.
   */
  params: unknown[];
  /** Relative sampling weight (positive number). */
  weight: number;
}

export interface LoadTestScenario {
  specVersion: typeof LOADTEST_SPEC_VERSION;
  /** Stable machine id, e.g. 'read-heavy'. Lowercase slug. */
  scenarioId: string;
  /** Monotonically increasing scenario revision (pinned in the repo). */
  version: number;
  description?: string;
  /** Pinned PRNG seed — the schedule is a pure function of (id, version, seed). */
  seed: string;
  totalRequests: number;
  concurrency: number;
  timeoutMs: number;
  mix: ScenarioMixEntry[];
  /** Pinned fixture values referenced by mix params (block numbers, hashes, …). */
  fixtures: Record<string, string>;
}

/** One scheduled request: the mix entry chosen for this sequence slot. */
export interface ScheduledRequest {
  seq: number;
  method: string;
  params: unknown[];
}

// ─────────────────────────────────────────────────────────────
// Scenario parsing / validation
// ─────────────────────────────────────────────────────────────

export interface ScenarioParseResult {
  valid: boolean;
  errors: string[];
  scenario: LoadTestScenario | null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isInteger(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v);
}

const MAX_PARAM_DEPTH = 8;

/**
 * Collect fixture references anywhere inside a params value (strings inside
 * nested objects/arrays too, e.g. an eth_getLogs filter object).
 */
function fixtureRefs(value: unknown, depth = 0): string[] {
  if (depth > MAX_PARAM_DEPTH) return [];
  if (typeof value === 'string') {
    const m = FIXTURE_REF_RE.exec(value);
    return m && m[1] ? [m[1]] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((v) => fixtureRefs(v, depth + 1));
  }
  if (isPlainObject(value)) {
    return Object.values(value).flatMap((v) => fixtureRefs(v, depth + 1));
  }
  return [];
}

/**
 * Parse and validate a scenario document (spec `rpc-loadtest/v1`). Never
 * throws — every problem is reported in `errors`.
 */
export function parseScenario(input: unknown): ScenarioParseResult {
  const errors: string[] = [];
  if (!isPlainObject(input)) {
    return { valid: false, errors: ['scenario must be a JSON object'], scenario: null };
  }

  if (input.specVersion !== LOADTEST_SPEC_VERSION) {
    errors.push(`specVersion must be "${LOADTEST_SPEC_VERSION}"`);
  }

  const scenarioId = input.scenarioId;
  if (typeof scenarioId !== 'string' || !SCENARIO_ID_RE.test(scenarioId)) {
    errors.push('scenarioId must be a lowercase slug (1–64 chars, [a-z0-9-])');
  }

  const version = input.version;
  if (!isInteger(version) || version < 1) {
    errors.push('version must be an integer >= 1');
  }

  const seed = input.seed;
  if (typeof seed !== 'string' || seed.length === 0 || seed.length > 128) {
    errors.push('seed must be a non-empty string (max 128 chars)');
  }

  const totalRequests = input.totalRequests;
  if (!isInteger(totalRequests) || totalRequests < 1 || totalRequests > MAX_TOTAL_REQUESTS) {
    errors.push(`totalRequests must be an integer between 1 and ${MAX_TOTAL_REQUESTS}`);
  }

  const concurrency = input.concurrency;
  if (!isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY) {
    errors.push(`concurrency must be an integer between 1 and ${MAX_CONCURRENCY}`);
  }

  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) {
    errors.push(`timeoutMs must be an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`);
  }

  const fixtures: Record<string, string> = {};
  if (input.fixtures !== undefined) {
    if (!isPlainObject(input.fixtures)) {
      errors.push('fixtures must be an object of name → string value');
    } else {
      for (const [k, v] of Object.entries(input.fixtures)) {
        if (typeof v !== 'string' || v.length === 0 || v.length > 512) {
          errors.push(`fixture "${k}" must be a non-empty string (max 512 chars)`);
        } else {
          fixtures[k] = v;
        }
      }
    }
  }

  const mix: ScenarioMixEntry[] = [];
  if (!Array.isArray(input.mix) || input.mix.length === 0) {
    errors.push('mix must be a non-empty array');
  } else if (input.mix.length > MAX_MIX_ENTRIES) {
    errors.push(`mix may have at most ${MAX_MIX_ENTRIES} entries`);
  } else {
    let weightSum = 0;
    input.mix.forEach((entry, i) => {
      if (!isPlainObject(entry)) {
        errors.push(`mix[${i}] must be an object`);
        return;
      }
      if (typeof entry.method !== 'string' || !METHOD_NAME_RE.test(entry.method)) {
        errors.push(`mix[${i}].method must be a valid JSON-RPC method name`);
        return;
      }
      if (entry.params !== undefined && !Array.isArray(entry.params)) {
        errors.push(`mix[${i}].params must be an array`);
        return;
      }
      const params = (entry.params ?? []) as unknown[];
      const weight = entry.weight;
      if (typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0) {
        errors.push(`mix[${i}].weight must be a positive number`);
        return;
      }
      weightSum += weight;
      for (const ref of fixtureRefs(params)) {
        if (!(ref in fixtures)) {
          errors.push(`mix[${i}] references unknown fixture "${ref}"`);
        }
      }
      mix.push({ method: entry.method, params, weight });
    });
    if (mix.length > 0 && weightSum <= 0) {
      errors.push('mix weights must sum to a positive number');
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors, scenario: null };
  }

  return {
    valid: true,
    errors: [],
    scenario: {
      specVersion: LOADTEST_SPEC_VERSION,
      scenarioId: scenarioId as string,
      version: version as number,
      description: typeof input.description === 'string' ? input.description.slice(0, 512) : undefined,
      seed: seed as string,
      totalRequests: totalRequests as number,
      concurrency: concurrency as number,
      timeoutMs: timeoutMs as number,
      mix,
      fixtures,
    },
  };
}

// ─────────────────────────────────────────────────────────────
// Deterministic schedule
// ─────────────────────────────────────────────────────────────

/** Substitute "{{fixture:name}}" strings from the pinned fixtures (recursive). */
function substituteFixtures(value: unknown, fixtures: Record<string, string>, depth = 0): unknown {
  if (depth > MAX_PARAM_DEPTH) return value;
  if (typeof value === 'string') {
    const m = FIXTURE_REF_RE.exec(value);
    if (m && m[1] && m[1] in fixtures) return fixtures[m[1]];
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((v) => substituteFixtures(v, fixtures, depth + 1));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = substituteFixtures(v, fixtures, depth + 1);
    }
    return out;
  }
  return value;
}

/** Substitute "{{fixture:name}}" string params from the pinned fixtures. */
export function resolveParams(entry: ScenarioMixEntry, fixtures: Record<string, string>): unknown[] {
  return substituteFixtures(entry.params, fixtures) as unknown[];
}

/**
 * Expand a scenario into its deterministic request schedule. The sequence is
 * a pure function of (scenarioId, version, seed, mix, totalRequests) — the
 * CLI runner reproduces it bit-for-bit, which is what makes benchmark runs
 * reproducible (#754). Mix entries are sampled by cumulative weight.
 */
export function buildRequestSchedule(scenario: LoadTestScenario): ScheduledRequest[] {
  const totalWeight = scenario.mix.reduce((a, e) => a + e.weight, 0);
  const cumulative: number[] = [];
  let acc = 0;
  for (const entry of scenario.mix) {
    acc += entry.weight;
    cumulative.push(acc);
  }

  const rand = seededRandom(`${scenario.scenarioId}@v${scenario.version}:${scenario.seed}`);
  const schedule: ScheduledRequest[] = [];
  for (let seq = 0; seq < scenario.totalRequests; seq++) {
    const r = rand() * totalWeight;
    let idx = cumulative.findIndex((c) => r < c);
    if (idx < 0) idx = scenario.mix.length - 1; // float edge: r === totalWeight
    const entry = scenario.mix[idx] ?? scenario.mix[0]!;
    schedule.push({ seq, method: entry.method, params: resolveParams(entry, scenario.fixtures) });
  }
  return schedule;
}

// ─────────────────────────────────────────────────────────────
// Samples and summaries
// ─────────────────────────────────────────────────────────────

export interface RequestSample {
  seq: number;
  method: string;
  ok: boolean;
  latencyMs: number;
  error: string | null;
}

export interface SummaryStats {
  count: number;
  okCount: number;
  errorCount: number;
  /** errorCount / count × 100; null when count is 0. */
  errorRatePct: number | null;
  latencyMinMs: number | null;
  latencyMeanMs: number | null;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  latencyP99Ms: number | null;
  latencyMaxMs: number | null;
}

function round2(x: number): number {
  return Math.round(x * 100) / 100;
}

/** Aggregate per-request samples into latency/error stats. */
export function summarizeSamples(samples: readonly RequestSample[]): SummaryStats {
  const count = samples.length;
  const okSamples = samples.filter((s) => s.ok);
  const latencies = okSamples
    .map((s) => s.latencyMs)
    .filter((n) => Number.isFinite(n) && n >= 0)
    .sort((a, b) => a - b);

  return {
    count,
    okCount: okSamples.length,
    errorCount: count - okSamples.length,
    errorRatePct: count > 0 ? round2(((count - okSamples.length) / count) * 100) : null,
    latencyMinMs: latencies.length > 0 ? round2(latencies[0]!) : null,
    latencyMeanMs:
      latencies.length > 0 ? round2(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null,
    latencyP50Ms: latencies.length > 0 ? round2(percentile(latencies, 50) ?? 0) : null,
    latencyP95Ms: latencies.length > 0 ? round2(percentile(latencies, 95) ?? 0) : null,
    latencyP99Ms: latencies.length > 0 ? round2(percentile(latencies, 99) ?? 0) : null,
    latencyMaxMs: latencies.length > 0 ? round2(latencies[latencies.length - 1]!) : null,
  };
}

// ─────────────────────────────────────────────────────────────
// Run result
// ─────────────────────────────────────────────────────────────

export interface MethodSummary extends SummaryStats {
  method: string;
}

export interface LoadTestRunResult {
  resultVersion: typeof LOADTEST_RESULT_VERSION;
  scenarioId: string;
  scenarioVersion: number;
  seed: string;
  endpointUrl: string;
  region: string;
  /** ISO-8601 timestamps bracketing the run. */
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  totalRequests: number;
  concurrency: number;
  overall: SummaryStats & { throughputRps: number | null };
  methods: MethodSummary[];
  /** Raw per-request samples. Present in runner output; not persisted by SkyNet. */
  samples?: RequestSample[];
}

function sanitizeError(err: unknown, maxLen = 200): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.slice(0, maxLen);
}

/**
 * Execute a scenario against one endpoint. A bounded worker pool walks the
 * deterministic schedule; each request is a single JSON-RPC call marked ok
 * when the endpoint answers HTTP 200 with a defined, error-free result.
 * Never throws — transport/HTTP/RPC failures land in the sample's `error`.
 */
export async function runLoadTest(opts: {
  scenario: LoadTestScenario;
  endpointUrl: string;
  region?: string;
  fetchImpl?: typeof fetch;
  nowFn?: () => number;
  dateFn?: () => Date;
}): Promise<LoadTestRunResult> {
  const { scenario, endpointUrl } = opts;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.nowFn ?? (() => Date.now());
  const dateFn = opts.dateFn ?? (() => new Date());

  const schedule = buildRequestSchedule(scenario);
  const samples: RequestSample[] = new Array(schedule.length);

  const startedAt = dateFn();
  const started = now();

  let next = 0;
  async function worker(): Promise<void> {
    while (next < schedule.length) {
      const item = schedule[next++]!;
      const t0 = now();
      let ok = false;
      let error: string | null = null;
      try {
        const res = await fetchImpl(endpointUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: item.seq + 1, method: item.method, params: item.params }),
          signal: AbortSignal.timeout(scenario.timeoutMs),
        });
        if (!res.ok) {
          error = `HTTP ${res.status}`;
        } else {
          const data: any = await res.json().catch(() => null);
          if (!data || typeof data !== 'object') {
            error = 'invalid_json';
          } else if (data.error) {
            const msg =
              typeof data.error === 'object' && data.error !== null
                ? String((data.error as any).message ?? 'rpc_error')
                : String(data.error);
            error = sanitizeError(msg);
          } else if (data.result === undefined || data.result === null) {
            error = 'missing_result';
          } else {
            ok = true;
          }
        }
      } catch (err: any) {
        error = sanitizeError(
          err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : err
        );
      }
      samples[item.seq] = {
        seq: item.seq,
        method: item.method,
        ok,
        latencyMs: now() - t0,
        error,
      };
    }
  }

  const workers = Array.from(
    { length: Math.min(scenario.concurrency, schedule.length) },
    () => worker()
  );
  await Promise.all(workers);

  const finished = now();
  const finishedAt = dateFn();
  const durationMs = Math.max(0, finished - started);

  const overallBase = summarizeSamples(samples);
  const throughputRps =
    durationMs > 0 && overallBase.count > 0 ? round2(overallBase.count / (durationMs / 1000)) : null;

  const byMethod = new Map<string, RequestSample[]>();
  for (const s of samples) {
    if (!byMethod.has(s.method)) byMethod.set(s.method, []);
    byMethod.get(s.method)!.push(s);
  }
  const methods: MethodSummary[] = [...byMethod.entries()]
    .map(([method, ss]) => ({ method, ...summarizeSamples(ss) }))
    .sort((a, b) => a.method.localeCompare(b.method));

  return {
    resultVersion: LOADTEST_RESULT_VERSION,
    scenarioId: scenario.scenarioId,
    scenarioVersion: scenario.version,
    seed: scenario.seed,
    endpointUrl,
    region: opts.region ?? 'local',
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs,
    totalRequests: scenario.totalRequests,
    concurrency: scenario.concurrency,
    overall: { ...overallBase, throughputRps },
    methods,
    samples,
  };
}

// ─────────────────────────────────────────────────────────────
// Ingestion validation
// ─────────────────────────────────────────────────────────────

export interface RunResultValidation {
  valid: boolean;
  errors: string[];
  result: LoadTestRunResult | null;
}

function isValidHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const u = new URL(value);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function isFiniteNumberOrNull(v: unknown): boolean {
  return v === null || (typeof v === 'number' && Number.isFinite(v));
}

function validateStats(input: unknown, label: string, errors: string[]): boolean {
  if (!isPlainObject(input)) {
    errors.push(`${label} must be an object`);
    return false;
  }
  const s = input as Record<string, unknown>;
  if (!isInteger(s.count) || (s.count as number) < 0) errors.push(`${label}.count must be an integer >= 0`);
  if (!isInteger(s.okCount) || (s.okCount as number) < 0) errors.push(`${label}.okCount must be an integer >= 0`);
  if (!isInteger(s.errorCount) || (s.errorCount as number) < 0)
    errors.push(`${label}.errorCount must be an integer >= 0`);
  for (const key of [
    'errorRatePct',
    'latencyMinMs',
    'latencyMeanMs',
    'latencyP50Ms',
    'latencyP95Ms',
    'latencyP99Ms',
    'latencyMaxMs',
  ]) {
    if (!isFiniteNumberOrNull(s[key])) errors.push(`${label}.${key} must be a finite number or null`);
  }
  return errors.length === 0;
}

/**
 * Validate a run-result payload submitted to POST /api/v1/network/loadtests.
 * `samples` is optional and, when present, is dropped from the returned
 * result — SkyNet persists aggregates only, never raw sample streams.
 */
export function validateRunResult(input: unknown): RunResultValidation {
  const errors: string[] = [];
  if (!isPlainObject(input)) {
    return { valid: false, errors: ['result must be a JSON object'], result: null };
  }

  if (input.resultVersion !== LOADTEST_RESULT_VERSION) {
    errors.push(`resultVersion must be "${LOADTEST_RESULT_VERSION}"`);
  }
  if (typeof input.scenarioId !== 'string' || !SCENARIO_ID_RE.test(input.scenarioId)) {
    errors.push('scenarioId must be a lowercase slug (1–64 chars, [a-z0-9-])');
  }
  if (!isInteger(input.scenarioVersion) || input.scenarioVersion < 1) {
    errors.push('scenarioVersion must be an integer >= 1');
  }
  if (typeof input.seed !== 'string' || input.seed.length === 0 || input.seed.length > 128) {
    errors.push('seed must be a non-empty string (max 128 chars)');
  }
  if (!isValidHttpUrl(input.endpointUrl)) {
    errors.push('endpointUrl must be a valid http(s) URL');
  }
  if (
    input.region !== undefined &&
    (typeof input.region !== 'string' || input.region.length === 0 || input.region.length > 64)
  ) {
    errors.push('region must be a non-empty string (max 64 chars)');
  }
  const startedMs = typeof input.startedAt === 'string' ? Date.parse(input.startedAt) : NaN;
  if (!Number.isFinite(startedMs)) {
    errors.push('startedAt must be an ISO-8601 timestamp');
  }
  if (!isInteger(input.durationMs) || input.durationMs < 0) {
    errors.push('durationMs must be an integer >= 0');
  }
  if (!isInteger(input.totalRequests) || input.totalRequests < 1 || input.totalRequests > MAX_TOTAL_REQUESTS) {
    errors.push(`totalRequests must be an integer between 1 and ${MAX_TOTAL_REQUESTS}`);
  }
  if (!isInteger(input.concurrency) || input.concurrency < 1 || input.concurrency > MAX_CONCURRENCY) {
    errors.push(`concurrency must be an integer between 1 and ${MAX_CONCURRENCY}`);
  }

  validateStats(input.overall, 'overall', errors);
  if (isPlainObject(input.overall) && !isFiniteNumberOrNull((input.overall as any).throughputRps)) {
    errors.push('overall.throughputRps must be a finite number or null');
  }

  if (!Array.isArray(input.methods) || input.methods.length === 0) {
    errors.push('methods must be a non-empty array');
  } else if (input.methods.length > MAX_METHODS_IN_RESULT) {
    errors.push(`methods may have at most ${MAX_METHODS_IN_RESULT} entries`);
  } else {
    input.methods.forEach((m, i) => {
      if (!isPlainObject(m) || typeof m.method !== 'string' || !METHOD_NAME_RE.test(m.method)) {
        errors.push(`methods[${i}].method must be a valid JSON-RPC method name`);
        return;
      }
      validateStats(m, `methods[${i}]`, errors);
    });
  }

  if (input.samples !== undefined && !Array.isArray(input.samples)) {
    errors.push('samples, when present, must be an array');
  }

  if (errors.length > 0) {
    return { valid: false, errors, result: null };
  }

  const { samples: _dropped, ...rest } = input as Record<string, unknown>;
  return {
    valid: true,
    errors: [],
    result: {
      ...(rest as unknown as LoadTestRunResult),
      resultVersion: LOADTEST_RESULT_VERSION,
      region: (input.region as string | undefined) ?? 'local',
    },
  };
}

// ─────────────────────────────────────────────────────────────
// Benchmark-pipeline export
// ─────────────────────────────────────────────────────────────

/** One flat metric record consumed by the external benchmark pipeline. */
export interface BenchmarkExportRecord {
  benchmark: 'rpc_loadtest';
  scenarioId: string;
  scenarioVersion: number;
  seed: string;
  endpointUrl: string;
  region: string;
  /** '__all__' for run-wide metrics, otherwise the RPC method name. */
  method: string;
  metric:
    | 'throughput_rps'
    | 'error_rate_pct'
    | 'latency_mean_ms'
    | 'latency_p50_ms'
    | 'latency_p95_ms'
    | 'latency_p99_ms';
  value: number;
  unit: 'rps' | 'pct' | 'ms';
  measuredAt: string;
}

export interface BenchmarkExport {
  exportVersion: typeof BENCHMARK_EXPORT_VERSION;
  records: BenchmarkExportRecord[];
}

const OVERALL_METHOD_LABEL = '__all__';

/**
 * Flatten a run result into versioned metric records for the benchmark
 * pipeline (#754). Null stats (e.g. no successful requests) are skipped so
 * downstream consumers only ever see real numbers.
 */
export function toBenchmarkExport(result: LoadTestRunResult): BenchmarkExport {
  const base = {
    benchmark: 'rpc_loadtest' as const,
    scenarioId: result.scenarioId,
    scenarioVersion: result.scenarioVersion,
    seed: result.seed,
    endpointUrl: result.endpointUrl,
    region: result.region,
    measuredAt: result.startedAt,
  };

  const records: BenchmarkExportRecord[] = [];
  const push = (
    method: string,
    metric: BenchmarkExportRecord['metric'],
    unit: BenchmarkExportRecord['unit'],
    value: number | null
  ) => {
    if (value === null) return;
    records.push({ ...base, method, metric, unit, value });
  };

  const emit = (method: string, s: SummaryStats, throughputRps: number | null) => {
    push(method, 'throughput_rps', 'rps', throughputRps);
    push(method, 'error_rate_pct', 'pct', s.errorRatePct);
    push(method, 'latency_mean_ms', 'ms', s.latencyMeanMs);
    push(method, 'latency_p50_ms', 'ms', s.latencyP50Ms);
    push(method, 'latency_p95_ms', 'ms', s.latencyP95Ms);
    push(method, 'latency_p99_ms', 'ms', s.latencyP99Ms);
  };

  emit(OVERALL_METHOD_LABEL, result.overall, result.overall.throughputRps);
  for (const m of result.methods) {
    emit(m.method, m, null);
  }

  return { exportVersion: BENCHMARK_EXPORT_VERSION, records };
}

// ─────────────────────────────────────────────────────────────
// Persistence (migration 164)
// ─────────────────────────────────────────────────────────────

export const INSERT_RUN_SQL = `
  INSERT INTO skynet.rpc_loadtest_runs
    (scenario_id, scenario_version, seed, endpoint_url, region, started_at,
     duration_ms, total_requests, concurrency, ok_count, error_count,
     throughput_rps, latency_p50_ms, latency_p95_ms, latency_p99_ms, summary)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
  RETURNING id
`;

/** Bind parameters for INSERT_RUN_SQL, in order. */
export function runInsertParams(result: LoadTestRunResult): unknown[] {
  return [
    result.scenarioId,
    result.scenarioVersion,
    result.seed,
    result.endpointUrl,
    result.region,
    result.startedAt,
    result.durationMs,
    result.totalRequests,
    result.concurrency,
    result.overall.okCount,
    result.overall.errorCount,
    result.overall.throughputRps,
    result.overall.latencyP50Ms,
    result.overall.latencyP95Ms,
    result.overall.latencyP99Ms,
    JSON.stringify({ overall: result.overall, methods: result.methods }),
  ];
}

/** Shape of one row returned by the GET endpoint. */
export interface StoredRun {
  id: number;
  scenarioId: string;
  scenarioVersion: number;
  seed: string;
  endpointUrl: string;
  region: string;
  startedAt: string;
  durationMs: number;
  totalRequests: number;
  concurrency: number;
  okCount: number;
  errorCount: number;
  throughputRps: number | null;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
  latencyP99Ms: number | null;
  summary: unknown;
}

function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Map a raw skynet.rpc_loadtest_runs row to the API shape. */
export function rowToStoredRun(row: any): StoredRun {
  return {
    id: Number(row.id),
    scenarioId: String(row.scenario_id),
    scenarioVersion: Number(row.scenario_version),
    seed: String(row.seed),
    endpointUrl: String(row.endpoint_url),
    region: String(row.region),
    startedAt: new Date(row.started_at).toISOString(),
    durationMs: Number(row.duration_ms),
    totalRequests: Number(row.total_requests),
    concurrency: Number(row.concurrency),
    okCount: Number(row.ok_count),
    errorCount: Number(row.error_count),
    throughputRps: numOrNull(row.throughput_rps),
    latencyP50Ms: numOrNull(row.latency_p50_ms),
    latencyP95Ms: numOrNull(row.latency_p95_ms),
    latencyP99Ms: numOrNull(row.latency_p99_ms),
    summary: row.summary ?? null,
  };
}
