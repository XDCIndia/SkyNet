#!/usr/bin/env node
/**
 * RPC load-testing harness for XDC endpoints (#754).
 *
 * Runs a versioned, reproducible scenario (spec "rpc-loadtest/v1") against a
 * single JSON-RPC endpoint and emits a "rpc-loadtest-result/v1" document.
 * The request schedule is a pure function of (scenarioId, version, seed, mix)
 * — the FNV-1a + mulberry32 PRNG below is byte-identical to the one in
 * dashboard/lib/seeded-random.ts and dashboard/lib/rpc-loadtest.ts, so a
 * scenario produces the same schedule everywhere (see
 * docs/RPC-LOADTESTING.md for the reproducibility spec).
 *
 * Usage:
 *   node scripts/rpc-loadtest.mjs \
 *     --scenario benchmarks/scenarios/read-heavy.v1.json \
 *     --endpoint https://rpc.xdc.org \
 *     [--region eu-west-1] \
 *     [--out result.json]            run result (default stdout)
 *     [--export export.json]         flat benchmark-pipeline metric records
 *     [--ingest https://skynet.example.com]   POST the result to SkyNet
 *     [--key <api-key>]              bearer token for --ingest
 *     [--requests N] [--concurrency N] [--timeout-ms N]   scenario overrides
 *
 * Exit codes:
 *   0  run completed (check the result's errorRatePct for endpoint health)
 *   1  usage error / scenario invalid / ingestion failed
 */

import fs from 'node:fs';

// ─────────────────────────────────────────────────────────────
// Deterministic PRNG — keep byte-identical to
// dashboard/lib/seeded-random.ts (FNV-1a 32-bit + mulberry32).
// ─────────────────────────────────────────────────────────────

function hashSeed(seed) {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function seededRandom(seed) {
  let state = hashSeed(seed) | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ─────────────────────────────────────────────────────────────
// Scenario loading + deterministic schedule
// ─────────────────────────────────────────────────────────────

const SPEC_VERSION = 'rpc-loadtest/v1';
const RESULT_VERSION = 'rpc-loadtest-result/v1';
const EXPORT_VERSION = 'skynet-benchmark-export/v1';
const FIXTURE_REF_RE = /^\{\{fixture:([a-zA-Z0-9_-]{1,64})\}\}$/;
const MAX_PARAM_DEPTH = 8;

function fail(message) {
  console.error(`[rpc-loadtest] ${message}`);
  process.exit(1);
}

function loadScenario(path) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(path, 'utf-8'));
  } catch (err) {
    fail(`cannot read scenario ${path}: ${err.message}`);
  }
  if (doc.specVersion !== SPEC_VERSION) {
    fail(`scenario specVersion must be "${SPEC_VERSION}" (got "${doc.specVersion}")`);
  }
  if (!Array.isArray(doc.mix) || doc.mix.length === 0) fail('scenario mix must be a non-empty array');
  const totalWeight = doc.mix.reduce((a, e) => a + (typeof e.weight === 'number' ? e.weight : 0), 0);
  if (!(totalWeight > 0)) fail('scenario mix weights must sum to a positive number');
  return {
    ...doc,
    fixtures: doc.fixtures ?? {},
    timeoutMs: doc.timeoutMs ?? 10000,
  };
}

function substituteFixtures(value, fixtures, depth = 0) {
  if (depth > MAX_PARAM_DEPTH) return value;
  if (typeof value === 'string') {
    const m = FIXTURE_REF_RE.exec(value);
    if (m && m[1] && m[1] in fixtures) return fixtures[m[1]];
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => substituteFixtures(v, fixtures, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = substituteFixtures(v, fixtures, depth + 1);
    return out;
  }
  return value;
}

function buildRequestSchedule(scenario) {
  const totalWeight = scenario.mix.reduce((a, e) => a + e.weight, 0);
  const cumulative = [];
  let acc = 0;
  for (const entry of scenario.mix) {
    acc += entry.weight;
    cumulative.push(acc);
  }
  const rand = seededRandom(`${scenario.scenarioId}@v${scenario.version}:${scenario.seed}`);
  const schedule = [];
  for (let seq = 0; seq < scenario.totalRequests; seq++) {
    const r = rand() * totalWeight;
    let idx = cumulative.findIndex((c) => r < c);
    if (idx < 0) idx = scenario.mix.length - 1;
    const entry = scenario.mix[idx] ?? scenario.mix[0];
    schedule.push({ seq, method: entry.method, params: substituteFixtures(entry.params ?? [], scenario.fixtures) });
  }
  return schedule;
}

// ─────────────────────────────────────────────────────────────
// Runner + summary
// ─────────────────────────────────────────────────────────────

function percentile(sortedAsc, p) {
  if (sortedAsc.length === 0) return null;
  if (p <= 0) return sortedAsc[0];
  if (p >= 100) return sortedAsc[sortedAsc.length - 1];
  const rank = Math.ceil((p / 100) * sortedAsc.length);
  return sortedAsc[Math.min(rank, sortedAsc.length) - 1];
}

const round2 = (x) => Math.round(x * 100) / 100;

function summarizeSamples(samples) {
  const count = samples.length;
  const okSamples = samples.filter((s) => s.ok);
  const latencies = okSamples.map((s) => s.latencyMs).sort((a, b) => a - b);
  return {
    count,
    okCount: okSamples.length,
    errorCount: count - okSamples.length,
    errorRatePct: count > 0 ? round2(((count - okSamples.length) / count) * 100) : null,
    latencyMinMs: latencies.length > 0 ? round2(latencies[0]) : null,
    latencyMeanMs: latencies.length > 0 ? round2(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null,
    latencyP50Ms: latencies.length > 0 ? round2(percentile(latencies, 50)) : null,
    latencyP95Ms: latencies.length > 0 ? round2(percentile(latencies, 95)) : null,
    latencyP99Ms: latencies.length > 0 ? round2(percentile(latencies, 99)) : null,
    latencyMaxMs: latencies.length > 0 ? round2(latencies[latencies.length - 1]) : null,
  };
}

async function runLoadTest(scenario, endpointUrl, region) {
  const schedule = buildRequestSchedule(scenario);
  const samples = new Array(schedule.length);
  const startedAt = new Date();
  const started = Date.now();

  let next = 0;
  async function worker() {
    while (next < schedule.length) {
      const item = schedule[next++];
      const t0 = Date.now();
      let ok = false;
      let error = null;
      try {
        const res = await fetch(endpointUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: item.seq + 1, method: item.method, params: item.params }),
          signal: AbortSignal.timeout(scenario.timeoutMs),
        });
        if (!res.ok) {
          error = `HTTP ${res.status}`;
        } else {
          const data = await res.json().catch(() => null);
          if (!data || typeof data !== 'object') error = 'invalid_json';
          else if (data.error) {
            error = String(typeof data.error === 'object' && data.error !== null
              ? data.error.message ?? 'rpc_error'
              : data.error).slice(0, 200);
          } else if (data.result === undefined || data.result === null) error = 'missing_result';
          else ok = true;
        }
      } catch (err) {
        error = (err?.name === 'TimeoutError' || err?.name === 'AbortError' ? 'timeout' : String(err)).slice(0, 200);
      }
      samples[item.seq] = { seq: item.seq, method: item.method, ok, latencyMs: Date.now() - t0, error };
    }
  }

  const workers = Array.from({ length: Math.min(scenario.concurrency, schedule.length) }, () => worker());
  await Promise.all(workers);

  const durationMs = Math.max(0, Date.now() - started);
  const finishedAt = new Date();

  const overall = summarizeSamples(samples);
  const throughputRps = durationMs > 0 && overall.count > 0 ? round2(overall.count / (durationMs / 1000)) : null;

  const byMethod = new Map();
  for (const s of samples) {
    if (!byMethod.has(s.method)) byMethod.set(s.method, []);
    byMethod.get(s.method).push(s);
  }
  const methods = [...byMethod.entries()]
    .map(([method, ss]) => ({ method, ...summarizeSamples(ss) }))
    .sort((a, b) => a.method.localeCompare(b.method));

  return {
    resultVersion: RESULT_VERSION,
    scenarioId: scenario.scenarioId,
    scenarioVersion: scenario.version,
    seed: scenario.seed,
    endpointUrl,
    region,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs,
    totalRequests: scenario.totalRequests,
    concurrency: scenario.concurrency,
    overall: { ...overall, throughputRps },
    methods,
    samples,
  };
}

function toBenchmarkExport(result) {
  const base = {
    benchmark: 'rpc_loadtest',
    scenarioId: result.scenarioId,
    scenarioVersion: result.scenarioVersion,
    seed: result.seed,
    endpointUrl: result.endpointUrl,
    region: result.region,
    measuredAt: result.startedAt,
  };
  const records = [];
  const push = (method, metric, unit, value) => {
    if (value === null || value === undefined) return;
    records.push({ ...base, method, metric, unit, value });
  };
  const emit = (method, s, throughputRps) => {
    push(method, 'throughput_rps', 'rps', throughputRps);
    push(method, 'error_rate_pct', 'pct', s.errorRatePct);
    push(method, 'latency_mean_ms', 'ms', s.latencyMeanMs);
    push(method, 'latency_p50_ms', 'ms', s.latencyP50Ms);
    push(method, 'latency_p95_ms', 'ms', s.latencyP95Ms);
    push(method, 'latency_p99_ms', 'ms', s.latencyP99Ms);
  };
  emit('__all__', result.overall, result.overall.throughputRps);
  for (const m of result.methods) emit(m.method, m, null);
  return { exportVersion: EXPORT_VERSION, records };
}

// ─────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = { region: 'local' };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const value = argv[++i];
    switch (key) {
      case '--scenario': args.scenario = value; break;
      case '--endpoint': args.endpoint = value; break;
      case '--region': args.region = value; break;
      case '--out': args.out = value; break;
      case '--export': args.export = value; break;
      case '--ingest': args.ingest = value; break;
      case '--key': args.key = value; break;
      case '--requests': args.requests = Number.parseInt(value, 10); break;
      case '--concurrency': args.concurrency = Number.parseInt(value, 10); break;
      case '--timeout-ms': args.timeoutMs = Number.parseInt(value, 10); break;
      default: fail(`unknown argument: ${key}`);
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.scenario) fail('missing --scenario <path>');
  if (!args.endpoint || !/^https?:\/\//.test(args.endpoint)) fail('missing or invalid --endpoint <url>');

  const scenario = loadScenario(args.scenario);
  if (Number.isInteger(args.requests) && args.requests > 0) scenario.totalRequests = args.requests;
  if (Number.isInteger(args.concurrency) && args.concurrency > 0) scenario.concurrency = args.concurrency;
  if (Number.isInteger(args.timeoutMs) && args.timeoutMs > 0) scenario.timeoutMs = args.timeoutMs;

  console.error(
    `[rpc-loadtest] ${scenario.scenarioId}@v${scenario.version} → ${args.endpoint} ` +
    `(${scenario.totalRequests} requests, concurrency ${scenario.concurrency}, seed "${scenario.seed}")`
  );

  const result = await runLoadTest(scenario, args.endpoint, args.region);
  console.error(
    `[rpc-loadtest] done in ${result.durationMs}ms — ${result.overall.okCount}/${result.overall.count} ok ` +
    `(${result.overall.errorRatePct}% errors), p95 ${result.overall.latencyP95Ms}ms, ` +
    `${result.overall.throughputRps} rps`
  );

  const resultJson = JSON.stringify(result, null, 2);
  if (args.out) {
    fs.writeFileSync(args.out, resultJson + '\n');
    console.error(`[rpc-loadtest] result written to ${args.out}`);
  } else {
    process.stdout.write(resultJson + '\n');
  }

  if (args.export) {
    fs.writeFileSync(args.export, JSON.stringify(toBenchmarkExport(result), null, 2) + '\n');
    console.error(`[rpc-loadtest] benchmark export written to ${args.export}`);
  }

  if (args.ingest) {
    // SkyNet persists aggregates only — never ship raw sample streams.
    const { samples: _dropped, ...ingestBody } = result;
    const res = await fetch(`${args.ingest.replace(/\/$/, '')}/api/v1/network/loadtests`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(args.key ? { Authorization: `Bearer ${args.key}` } : {}),
      },
      body: JSON.stringify(ingestBody),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      fail(`ingestion failed: HTTP ${res.status} ${body.slice(0, 300)}`);
    }
    const data = await res.json().catch(() => null);
    console.error(`[rpc-loadtest] ingested into SkyNet (run id ${data?.data?.id ?? 'unknown'})`);
  }
}

main().catch((err) => fail(err?.message ?? String(err)));
