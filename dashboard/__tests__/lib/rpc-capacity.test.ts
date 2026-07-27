import { describe, it, expect } from 'vitest';
import {
  aggregateConsumerUsage,
  aggregateMethodUsage,
  buildLatencyLeaderboard,
  computeUnitsFor,
  evaluateBurnRate,
  getBurnRateConfig,
  getCuWeights,
  normalizeMeterEvent,
  DEFAULT_CU_WEIGHTS,
  DEFAULT_BUDGET_CU_PER_HOUR,
  type MeterEventRow,
} from '@/lib/rpc-capacity';
import type { ProbeRow } from '@/lib/rpc-probes';

const meterRow = (over: Partial<MeterEventRow>): MeterEventRow => ({
  consumer: 'integrator-a',
  method: 'eth_blockNumber',
  cu: 1,
  ok: true,
  latency_ms: 100,
  endpoint_url: 'https://rpc.xdc.org',
  ts: new Date('2026-07-26T00:00:00Z'),
  ...over,
});

describe('getCuWeights', () => {
  it('returns the defaults when no env override is set', () => {
    const weights = getCuWeights(undefined);
    expect(weights).toEqual(DEFAULT_CU_WEIGHTS);
    expect(weights.eth_getLogs).toBe(20);
  });

  it('applies valid method=weight overrides and keeps the rest', () => {
    const weights = getCuWeights('eth_call=10,eth_blockNumber=2');
    expect(weights.eth_call).toBe(10);
    expect(weights.eth_blockNumber).toBe(2);
    expect(weights.eth_getLogs).toBe(20);
  });

  it('drops malformed entries, bad methods and out-of-range weights', () => {
    const weights = getCuWeights('=5,eth_call=,eth_call=0,eth_call=abc,evil name=9,;drop=3,eth_call=7');
    expect(weights.eth_call).toBe(7);
    expect(weights['evil name']).toBeUndefined();
    expect(weights[';drop']).toBeUndefined();
  });
});

describe('computeUnitsFor', () => {
  it('charges exact matches at their configured weight', () => {
    expect(computeUnitsFor('eth_getLogs')).toBe(20);
    expect(computeUnitsFor('eth_blockNumber')).toBe(1);
  });

  it('charges namespace prefixes for trace/debug methods', () => {
    expect(computeUnitsFor('debug_traceTransaction')).toBe(50);
    expect(computeUnitsFor('trace_block')).toBe(50);
  });

  it('falls back to 1 CU for unknown methods', () => {
    expect(computeUnitsFor('eth_someFutureMethod')).toBe(1);
  });

  it('prefers the longest matching prefix', () => {
    const weights = { debug_: 50, debug_trace: 99 };
    // exact match on 'debug_trace' only applies to that literal method;
    // prefix matching needs trailing-underscore keys.
    expect(computeUnitsFor('debug_traceTransaction', weights)).toBe(50);
    expect(computeUnitsFor('debug_trace', weights)).toBe(99);
  });
});

describe('normalizeMeterEvent', () => {
  it('computes CU server-side from the method', () => {
    const e = normalizeMeterEvent({ consumer: 'integrator-a', method: 'eth_getLogs' });
    expect(e).not.toBeNull();
    expect(e!.cu).toBe(20);
    expect(e!.ok).toBe(true);
  });

  it('rejects invalid consumers, methods and latencies', () => {
    expect(normalizeMeterEvent({ consumer: 'bad consumer!', method: 'eth_call' })).toBeNull();
    expect(normalizeMeterEvent({ consumer: 'a', method: 'eth_;DROP' })).toBeNull();
    expect(normalizeMeterEvent({ consumer: 'a', method: 'eth_call', latencyMs: -1 })).toBeNull();
    expect(normalizeMeterEvent(null)).toBeNull();
    expect(normalizeMeterEvent('x')).toBeNull();
  });

  it('rejects non-http endpoint URLs and far-future timestamps', () => {
    expect(
      normalizeMeterEvent({ consumer: 'a', method: 'eth_call', endpointUrl: 'javascript:alert(1)' })
    ).toBeNull();
    expect(
      normalizeMeterEvent({ consumer: 'a', method: 'eth_call', ts: '2999-01-01T00:00:00Z' })
    ).toBeNull();
  });

  it('honours ok=false and valid optional fields', () => {
    const e = normalizeMeterEvent({
      consumer: 'a',
      method: 'eth_call',
      ok: false,
      latencyMs: 42.6,
      endpointUrl: 'https://rpc.xdc.org',
      ts: '2026-07-26T00:00:00Z',
    });
    expect(e).not.toBeNull();
    expect(e!.ok).toBe(false);
    expect(e!.latencyMs).toBe(43);
    expect(e!.endpointUrl).toBe('https://rpc.xdc.org/');
    expect(e!.ts.toISOString()).toBe('2026-07-26T00:00:00.000Z');
  });
});

describe('aggregateConsumerUsage', () => {
  it('attributes CU to consumers with share, error rate and top methods', () => {
    const rows: MeterEventRow[] = [
      meterRow({ consumer: 'heavy', method: 'eth_getLogs', cu: 20 }),
      meterRow({ consumer: 'heavy', method: 'eth_getLogs', cu: 20 }),
      meterRow({ consumer: 'heavy', method: 'eth_call', cu: 5, ok: false, latency_ms: null }),
      meterRow({ consumer: 'light', method: 'eth_blockNumber', cu: 1 }),
    ];

    const usage = aggregateConsumerUsage(rows);
    expect(usage).toHaveLength(2);

    const heavy = usage[0]!;
    expect(heavy.consumer).toBe('heavy');
    expect(heavy.totalCu).toBe(45);
    expect(heavy.cuSharePct).toBe(97.83);
    expect(heavy.requests).toBe(3);
    expect(heavy.errorCount).toBe(1);
    expect(heavy.errorRatePct).toBe(33.33);
    expect(heavy.topMethods[0]!.method).toBe('eth_getLogs');
    expect(heavy.topMethods[0]!.totalCu).toBe(40);

    const light = usage[1]!;
    expect(light.consumer).toBe('light');
    expect(light.totalCu).toBe(1);
    expect(light.cuSharePct).toBe(2.17);
  });

  it('returns an empty array for no rows', () => {
    expect(aggregateConsumerUsage([])).toEqual([]);
  });
});

describe('aggregateMethodUsage', () => {
  it('rolls CU up per method sorted by total CU', () => {
    const rows: MeterEventRow[] = [
      meterRow({ method: 'eth_blockNumber', cu: 1 }),
      meterRow({ method: 'eth_blockNumber', cu: 1 }),
      meterRow({ method: 'eth_getLogs', cu: 20 }),
    ];
    const usage = aggregateMethodUsage(rows);
    expect(usage[0]!.method).toBe('eth_getLogs');
    expect(usage[0]!.totalCu).toBe(20);
    expect(usage[1]!.method).toBe('eth_blockNumber');
    expect(usage[1]!.avgCuPerRequest).toBe(1);
  });
});

describe('evaluateBurnRate', () => {
  const config = { budgetCuPerHour: 100, warningRatio: 1, criticalRatio: 2 };
  const now = new Date('2026-07-26T01:00:00Z');

  it('is ok when the rate is under budget', () => {
    const rows = [meterRow({ cu: 50, ts: new Date('2026-07-26T00:30:00Z') })];
    const status = evaluateBurnRate(rows, config, 1, now);
    expect(status.severity).toBe('ok');
    expect(status.rateCuPerHour).toBe(50);
    expect(status.ratio).toBe(0.5);
  });

  it('warns at budget and goes critical at 2x budget', () => {
    const warn = evaluateBurnRate(
      [meterRow({ cu: 150, ts: new Date('2026-07-26T00:30:00Z') })],
      config,
      1,
      now
    );
    expect(warn.severity).toBe('warning');

    const crit = evaluateBurnRate(
      [meterRow({ cu: 250, ts: new Date('2026-07-26T00:30:00Z') })],
      config,
      1,
      now
    );
    expect(crit.severity).toBe('critical');
    expect(crit.ratio).toBe(2.5);
  });

  it('ignores rows outside the window and surfaces top consumers', () => {
    const rows = [
      meterRow({ consumer: 'old', cu: 10_000, ts: new Date('2026-07-25T00:00:00Z') }),
      meterRow({ consumer: 'spiky', cu: 120, ts: new Date('2026-07-26T00:45:00Z') }),
    ];
    const status = evaluateBurnRate(rows, config, 1, now);
    expect(status.totalCu).toBe(120);
    expect(status.severity).toBe('warning');
    expect(status.topConsumers).toEqual([{ consumer: 'spiky', totalCu: 120 }]);
  });

  it('handles empty input and reads defaults from env', () => {
    const status = evaluateBurnRate([], config, 1, now);
    expect(status.severity).toBe('ok');
    expect(status.totalCu).toBe(0);

    const defaults = getBurnRateConfig();
    expect(defaults.budgetCuPerHour).toBe(DEFAULT_BUDGET_CU_PER_HOUR);
  });
});

describe('buildLatencyLeaderboard', () => {
  const probeRow = (over: Partial<ProbeRow>): ProbeRow => ({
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

  it('ranks endpoints by p50 latency, fastest first', () => {
    const rows: ProbeRow[] = [
      probeRow({ endpoint_url: 'https://slow.example', latency_ms: 400 }),
      probeRow({ endpoint_url: 'https://slow.example', latency_ms: 500 }),
      probeRow({ endpoint_url: 'https://fast.example', latency_ms: 50 }),
      probeRow({ endpoint_url: 'https://fast.example', latency_ms: 70 }),
      probeRow({ endpoint_url: 'https://mid.example', latency_ms: 200 }),
    ];

    const board = buildLatencyLeaderboard(rows);
    expect(board.map((e) => e.endpointUrl)).toEqual([
      'https://fast.example',
      'https://mid.example',
      'https://slow.example',
    ]);
    expect(board[0]!.rank).toBe(1);
    expect(board[0]!.p50LatencyMs).toBe(50);
    expect(board[0]!.uptimePct).toBe(100);
    expect(board[2]!.rank).toBe(3);
  });

  it('lists endpoints without successful probes unranked at the end', () => {
    const rows: ProbeRow[] = [
      probeRow({ endpoint_url: 'https://fast.example', latency_ms: 50 }),
      probeRow({
        endpoint_url: 'https://down.example',
        ok: false,
        latency_ms: null,
        error: 'timeout',
        block_number: null,
      }),
    ];

    const board = buildLatencyLeaderboard(rows);
    expect(board).toHaveLength(2);
    expect(board[0]!.endpointUrl).toBe('https://fast.example');
    expect(board[1]!.endpointUrl).toBe('https://down.example');
    expect(board[1]!.rank).toBeNull();
    expect(board[1]!.available).toBe(false);
    expect(board[1]!.uptimePct).toBe(0);
  });

  it('ignores tcp_connect / http_keyword synthetic check rows', () => {
    const rows: ProbeRow[] = [
      probeRow({ endpoint_url: 'https://fast.example', latency_ms: 50 }),
      probeRow({ endpoint_url: 'node1:8545', method: 'tcp_connect', latency_ms: 1 }),
    ];

    const board = buildLatencyLeaderboard(rows);
    expect(board).toHaveLength(1);
    expect(board[0]!.endpointUrl).toBe('https://fast.example');
  });
});
