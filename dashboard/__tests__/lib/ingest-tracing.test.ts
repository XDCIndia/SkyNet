/**
 * Tests for issue #685 — ingest-path tracing primitives
 * (lib/ingest-tracing.ts): the trace recorder, sampling policy, ring buffer,
 * latency summaries and trace persistence.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  startIngestTrace,
  shouldPersistTrace,
  recordCompletedTrace,
  getRecentTraces,
  clearRecentTraces,
  summarizeStageLatencies,
  percentile,
  persistIngestTrace,
  traceSampleRate,
  traceSlowMs,
  TRACE_BUFFER_CAP,
  DEFAULT_TRACE_SAMPLE_RATE,
  DEFAULT_TRACE_SLOW_MS,
  type IngestTrace,
} from '@/lib/ingest-tracing';

function manualClock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe('startIngestTrace / recorder (#685)', () => {
  it('records spans with offsets relative to the trace start', () => {
    const clock = manualClock();
    const trace = startIngestTrace('block', 'node-a', { now: clock.now, traceId: 'abc' });

    clock.advance(3);
    trace.span('parse', () => {
      clock.advance(2);
    });
    trace.addSpan('db_persist', clock.now() - trace.startedAtMs, 7);

    clock.advance(20);
    const done = trace.finish(true);

    expect(done.traceId).toBe('abc');
    expect(done.event).toBe('block');
    expect(done.nodeName).toBe('node-a');
    expect(done.ok).toBe(true);
    expect(done.durationMs).toBe(25);
    expect(done.spans).toEqual([
      { stage: 'parse', startOffsetMs: 3, durationMs: 2, ok: true },
      { stage: 'db_persist', startOffsetMs: 5, durationMs: 7, ok: true },
    ]);
  });

  it('marks a span failed when the wrapped function throws', () => {
    const clock = manualClock();
    const trace = startIngestTrace('hello', 'node-a', { now: clock.now });

    expect(() =>
      trace.span('validate', () => {
        throw new Error('bad secret');
      })
    ).toThrow('bad secret');

    const done = trace.finish(false, 'auth_fail');
    expect(done.ok).toBe(false);
    expect(done.error).toBe('auth_fail');
    expect(done.spans[0]?.ok).toBe(false);
    expect(done.spans[0]?.detail).toBe('bad secret');
  });

  it('times async spans', async () => {
    const clock = manualClock();
    const trace = startIngestTrace('hello', 'node-a', { now: clock.now });

    const result = await trace.asyncSpan('validate', async () => {
      clock.advance(11);
      return 42;
    });

    expect(result).toBe(42);
    const done = trace.finish();
    expect(done.spans[0]).toMatchObject({ stage: 'validate', durationMs: 11, ok: true });
  });

  it('sorts spans by start offset and clamps negative values', () => {
    const clock = manualClock();
    const trace = startIngestTrace('block', 'node-a', { now: clock.now });
    trace.addSpan('db_persist', 10, -5);
    trace.addSpan('parse', -2, 1);

    const done = trace.finish();
    expect(done.spans.map((s) => s.stage)).toEqual(['parse', 'db_persist']);
    expect(done.spans[0]?.startOffsetMs).toBe(0);
    expect(done.spans[1]?.durationMs).toBe(0);
  });

  it('ignores spans added after finish', () => {
    const trace = startIngestTrace('block', 'node-a', { now: manualClock().now });
    const done = trace.finish();
    trace.addSpan('db_persist', 0, 5);
    expect(done.spans).toHaveLength(0);
  });
});

describe('shouldPersistTrace (#685)', () => {
  it('always persists error traces', () => {
    expect(shouldPersistTrace({ ok: false, durationMs: 1 }, { rate: 0, slowMs: 1000 })).toBe(true);
  });

  it('always persists slow traces', () => {
    expect(
      shouldPersistTrace({ ok: true, durationMs: 250 }, { rate: 0, slowMs: 250 })
    ).toBe(true);
  });

  it('samples ordinary traces at the configured rate', () => {
    const opts = { rate: 0.5, slowMs: 1000 };
    expect(shouldPersistTrace({ ok: true, durationMs: 5 }, { ...opts, random: () => 0.4 })).toBe(true);
    expect(shouldPersistTrace({ ok: true, durationMs: 5 }, { ...opts, random: () => 0.6 })).toBe(false);
  });

  it('reads sampling knobs from the environment with sane fallbacks', () => {
    expect(traceSampleRate({} as unknown as NodeJS.ProcessEnv)).toBe(DEFAULT_TRACE_SAMPLE_RATE);
    expect(traceSampleRate({ INGEST_TRACE_SAMPLE_RATE: '0.25' } as unknown as NodeJS.ProcessEnv)).toBe(0.25);
    expect(traceSampleRate({ INGEST_TRACE_SAMPLE_RATE: '7' } as unknown as NodeJS.ProcessEnv)).toBe(DEFAULT_TRACE_SAMPLE_RATE);
    expect(traceSlowMs({} as unknown as NodeJS.ProcessEnv)).toBe(DEFAULT_TRACE_SLOW_MS);
    expect(traceSlowMs({ INGEST_TRACE_SLOW_MS: '500' } as unknown as NodeJS.ProcessEnv)).toBe(500);
    expect(traceSlowMs({ INGEST_TRACE_SLOW_MS: '-1' } as unknown as NodeJS.ProcessEnv)).toBe(DEFAULT_TRACE_SLOW_MS);
  });
});

describe('ring buffer (#685)', () => {
  beforeEach(() => clearRecentTraces());

  function makeTrace(id: string): IngestTrace {
    return {
      traceId: id,
      event: 'block',
      nodeName: 'node-a',
      startedAtMs: 1,
      durationMs: 5,
      ok: true,
      spans: [],
    };
  }

  it('returns traces newest-first and honors the limit', () => {
    recordCompletedTrace(makeTrace('t1'));
    recordCompletedTrace(makeTrace('t2'));
    recordCompletedTrace(makeTrace('t3'));

    expect(getRecentTraces(2).map((t) => t.traceId)).toEqual(['t3', 't2']);
    expect(getRecentTraces(50)).toHaveLength(3);
  });

  it('is hard-capped at TRACE_BUFFER_CAP', () => {
    for (let i = 0; i < TRACE_BUFFER_CAP + 10; i++) {
      recordCompletedTrace(makeTrace(`t${i}`));
    }
    const all = getRecentTraces(TRACE_BUFFER_CAP + 100);
    expect(all).toHaveLength(TRACE_BUFFER_CAP);
    expect(all[0]?.traceId).toBe(`t${TRACE_BUFFER_CAP + 9}`); // newest kept
  });
});

describe('summarizeStageLatencies (#685)', () => {
  it('computes nearest-rank percentiles', () => {
    expect(percentile([], 95)).toBeNull();
    expect(percentile([10, 20, 30, 40], 50)).toBe(20);
    expect(percentile([10, 20, 30, 40], 95)).toBe(40);
    expect(percentile([10, 20, 30, 40], 100)).toBe(40);
  });

  it('aggregates per-stage stats in pipeline order plus a total row', () => {
    const traces: IngestTrace[] = [
      {
        traceId: 'a', event: 'block', nodeName: 'n', startedAtMs: 0, durationMs: 20, ok: true,
        spans: [
          { stage: 'parse', startOffsetMs: 0, durationMs: 2, ok: true },
          { stage: 'db_persist', startOffsetMs: 2, durationMs: 10, ok: true },
        ],
      },
      {
        traceId: 'b', event: 'block', nodeName: 'n', startedAtMs: 0, durationMs: 40, ok: true,
        spans: [
          { stage: 'parse', startOffsetMs: 0, durationMs: 4, ok: true },
          { stage: 'db_persist', startOffsetMs: 4, durationMs: 30, ok: true },
        ],
      },
    ];

    const stats = summarizeStageLatencies(traces);
    expect(stats.map((s) => s.stage)).toEqual(['parse', 'db_persist', 'total']);

    const parse = stats[0]!;
    expect(parse.count).toBe(2);
    expect(parse.avgMs).toBe(3);
    expect(parse.maxMs).toBe(4);

    const total = stats[2]!;
    expect(total.p50Ms).toBe(20);
    expect(total.maxMs).toBe(40);
  });
});

describe('persistIngestTrace (#685)', () => {
  const trace: IngestTrace = {
    traceId: 'deadbeef',
    event: 'block',
    nodeName: 'node-a',
    chainId: 50,
    startedAtMs: 1_700_000_000_000,
    durationMs: 12,
    ok: true,
    spans: [{ stage: 'parse', startOffsetMs: 0, durationMs: 1, ok: true }],
  };

  it('inserts into skynet.ingest_traces', async () => {
    const calls: unknown[][] = [];
    const queryFn = async (text: string, params?: unknown[]) => {
      calls.push([text, params]);
      return { rows: [] };
    };

    const ok = await persistIngestTrace(queryFn, trace);
    expect(ok).toBe(true);
    const [sql, params] = calls[0] as [string, unknown[]];
    expect(sql).toContain('INSERT INTO skynet.ingest_traces');
    expect(params?.[0]).toBe('deadbeef');
    expect(params?.[4]).toBe(1_700_000_000); // seconds for to_timestamp()
    expect(JSON.parse(params?.[8] as string)).toHaveLength(1);
  });

  it('returns false when migration 190 is not applied (42P01)', async () => {
    const queryFn = async () => {
      throw Object.assign(new Error('relation "skynet.ingest_traces" does not exist'), { code: '42P01' });
    };
    await expect(persistIngestTrace(queryFn, trace)).resolves.toBe(false);
  });

  it('rethrows unexpected errors', async () => {
    const queryFn = async () => {
      throw new Error('connection reset');
    };
    await expect(persistIngestTrace(queryFn, trace)).rejects.toThrow('connection reset');
  });
});
