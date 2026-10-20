import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  otelTracesUrl,
  parseTraceparent,
  formatTraceparent,
  initOtel,
  shutdownOtel,
  startSpan,
  flushSpans,
  otelEnabled,
} from '@/lib/otel';

afterEach(() => {
  shutdownOtel();
  vi.unstubAllGlobals();
});

describe('otel on/off decision (#1134)', () => {
  it('is off by default and for invalid endpoints', () => {
    expect(otelTracesUrl({})).toBeNull();
    expect(otelTracesUrl({ OTEL_EXPORTER_OTLP_ENDPOINT: ' ' })).toBeNull();
    expect(otelTracesUrl({ OTEL_EXPORTER_OTLP_ENDPOINT: 'ftp://x' })).toBeNull();
    expect(otelTracesUrl({ OTEL_EXPORTER_OTLP_ENDPOINT: 'not a url' })).toBeNull();
  });

  it('derives /v1/traces from the endpoint', () => {
    expect(otelTracesUrl({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318/' })).toBe(
      'http://c:4318/v1/traces'
    );
  });

  it('startSpan is a shared no-op and sends nothing when off', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    expect(initOtel({})).toBe(false);
    const a = startSpan('x');
    const b = startSpan('y');
    expect(a).toBe(b);
    a.end();
    flushSpans();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(otelEnabled()).toBe(false);
  });
});

describe('traceparent', () => {
  const tp = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
  it('parses and round-trips', () => {
    const ctx = parseTraceparent(tp)!;
    expect(ctx).toEqual({ traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331', sampled: true });
    expect(formatTraceparent(ctx)).toBe(tp);
  });
  it('rejects malformed and all-zero ids', () => {
    expect(parseTraceparent(null)).toBeNull();
    expect(parseTraceparent('garbage')).toBeNull();
    expect(parseTraceparent(`00-${'0'.repeat(32)}-b7ad6b7169203331-01`)).toBeNull();
    expect(parseTraceparent(`00-0af7651916cd43dd8448eb211c80319c-${'0'.repeat(16)}-01`)).toBeNull();
  });
});

describe('export when enabled', () => {
  it('continues the incoming trace and POSTs OTLP JSON without blocking', () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    expect(initOtel({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318' })).toBe(true);

    const span = startSpan('heartbeat.ingest', {
      parent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      attributes: { route: '/hb' },
    });
    span.setAttribute('skynet.ingest_trace_id', span.context.traceId);
    span.setAttribute('n', 3);
    span.end();
    span.end(); // idempotent
    flushSpans();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('http://c:4318/v1/traces');
    const body = JSON.parse(init.body);
    const spans = body.resourceSpans[0].scopeSpans[0].spans;
    expect(spans).toHaveLength(1);
    expect(spans[0].traceId).toBe('0af7651916cd43dd8448eb211c80319c');
    expect(spans[0].parentSpanId).toBe('b7ad6b7169203331');
    expect(spans[0].attributes).toContainEqual({
      key: 'skynet.ingest_trace_id',
      value: { stringValue: '0af7651916cd43dd8448eb211c80319c' },
    });
  });

  it('swallows exporter failures', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('collector down')));
    initOtel({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://c:4318' });
    startSpan('x').end();
    expect(() => flushSpans()).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
  });
});
