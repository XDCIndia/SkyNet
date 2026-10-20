/**
 * lib/otel.ts — opt-in OpenTelemetry trace export (#1134).
 *
 * Off unless OTEL_EXPORTER_OTLP_ENDPOINT is set: startSpan() then returns a
 * shared no-op span (no allocation, no timers, no network). When on, finished
 * spans are queued in memory and POSTed as OTLP/HTTP JSON to
 * `<endpoint>/v1/traces` from a background timer — request handling never
 * awaits the exporter, and a failed export is dropped, never retried forever.
 *
 * Deliberately dependency-free (OTLP/JSON is a plain POST): the same choice
 * lib/ingest-tracing.ts made, and it keeps @opentelemetry out of the edge
 * middleware bundle and the lockfile. Swap in the Node SDK if metrics/logs
 * signals or auto-instrumentation are ever needed.
 */
import { randomBytes } from 'crypto';

export type SpanAttrs = Record<string, string | number | boolean>;

export interface TraceContext {
  traceId: string; // 32 hex
  spanId: string; // 16 hex
  sampled: boolean;
}

export interface OtelSpan {
  context: TraceContext;
  setAttribute(key: string, value: string | number | boolean): void;
  setError(message: string): void;
  end(): void;
}

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

/** W3C traceparent -> context. Invalid or all-zero ids return null. */
export function parseTraceparent(header: string | null | undefined): TraceContext | null {
  const m = TRACEPARENT_RE.exec((header ?? '').trim().toLowerCase());
  if (!m) return null;
  const [, traceId, spanId, flags] = m;
  if (/^0+$/.test(traceId!) || /^0+$/.test(spanId!)) return null;
  return { traceId: traceId!, spanId: spanId!, sampled: (parseInt(flags!, 16) & 1) === 1 };
}

export function formatTraceparent(ctx: TraceContext): string {
  return `00-${ctx.traceId}-${ctx.spanId}-${ctx.sampled ? '01' : '00'}`;
}

/** OTLP traces URL, or null when export is off (the on/off decision). */
export function otelTracesUrl(env: Record<string, string | undefined> = process.env): string | null {
  const raw = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return `${raw.replace(/\/+$/, '')}/v1/traces`;
  } catch {
    return null;
  }
}

const NOOP_CTX: TraceContext = {
  traceId: '0'.repeat(32),
  spanId: '0'.repeat(16),
  sampled: false,
};
const NOOP_SPAN: OtelSpan = {
  context: NOOP_CTX,
  setAttribute() {},
  setError() {},
  end() {},
};

interface FinishedSpan {
  name: string;
  ctx: TraceContext;
  parentSpanId?: string;
  startNs: bigint;
  endNs: bigint;
  attrs: SpanAttrs;
  error?: string;
}

const MAX_QUEUE = 512;
const FLUSH_BATCH = 64;
const FLUSH_INTERVAL_MS = 5000;
const EXPORT_TIMEOUT_MS = 5000;

let tracesUrl: string | null = null;
let serviceName = 'skynet-dashboard';
let queue: FinishedSpan[] = [];
let timer: ReturnType<typeof setInterval> | null = null;

const nowNs = () => BigInt(Date.now()) * BigInt(1_000_000);

function attrValue(v: string | number | boolean) {
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'boolean') return { boolValue: v };
  return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
}

export function buildOtlpPayload(spans: FinishedSpan[], service: string) {
  return {
    resourceSpans: [
      {
        resource: { attributes: [{ key: 'service.name', value: { stringValue: service } }] },
        scopeSpans: [
          {
            scope: { name: 'skynet' },
            spans: spans.map((s) => ({
              traceId: s.ctx.traceId,
              spanId: s.ctx.spanId,
              ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
              name: s.name,
              kind: 1,
              startTimeUnixNano: s.startNs.toString(),
              endTimeUnixNano: s.endNs.toString(),
              attributes: Object.entries(s.attrs).map(([key, v]) => ({ key, value: attrValue(v) })),
              status: s.error ? { code: 2, message: s.error } : { code: 1 },
            })),
          },
        ],
      },
    ],
  };
}

/** Fire-and-forget flush. Never throws; failures drop the batch. */
export function flushSpans(): void {
  if (!tracesUrl || queue.length === 0) return;
  const batch = queue;
  queue = [];
  void fetch(tracesUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildOtlpPayload(batch, serviceName)),
    signal: AbortSignal.timeout(EXPORT_TIMEOUT_MS),
  }).catch(() => {
    // ponytail: dropped, no retry/backoff; add if collector outages matter.
  });
}

/** Enable export when OTEL_EXPORTER_OTLP_ENDPOINT is set. Idempotent. Returns whether on. */
export function initOtel(env: Record<string, string | undefined> = process.env): boolean {
  if (timer) return true;
  tracesUrl = otelTracesUrl(env);
  if (!tracesUrl) return false;
  serviceName = env.OTEL_SERVICE_NAME?.trim() || 'skynet-dashboard';
  timer = setInterval(flushSpans, FLUSH_INTERVAL_MS);
  timer.unref?.();
  return true;
}

/** Test helper: turn export off and clear state. */
export function shutdownOtel(): void {
  if (timer) clearInterval(timer);
  timer = null;
  tracesUrl = null;
  queue = [];
}

export function otelEnabled(): boolean {
  return tracesUrl !== null;
}

/**
 * Start a span. `parent` is an incoming traceparent (header string or parsed
 * context); without one a new trace starts. No-op when export is off.
 */
export function startSpan(
  name: string,
  opts: { parent?: string | TraceContext | null; attributes?: SpanAttrs } = {}
): OtelSpan {
  if (!tracesUrl) return NOOP_SPAN;
  const parent = typeof opts.parent === 'string' ? parseTraceparent(opts.parent) : opts.parent ?? null;
  const ctx: TraceContext = {
    traceId: parent?.traceId ?? randomBytes(16).toString('hex'),
    spanId: randomBytes(8).toString('hex'),
    sampled: parent?.sampled ?? true,
  };
  const attrs: SpanAttrs = { ...opts.attributes };
  const startNs = nowNs();
  let error: string | undefined;
  let done = false;
  return {
    context: ctx,
    setAttribute(key, value) {
      attrs[key] = value;
    },
    setError(message) {
      error = message.slice(0, 200);
    },
    end() {
      if (done) return;
      done = true;
      if (!ctx.sampled || !tracesUrl) return;
      if (queue.length >= MAX_QUEUE) queue.shift();
      queue.push({ name, ctx, parentSpanId: parent?.spanId, startNs, endNs: nowNs(), attrs, error });
      if (queue.length >= FLUSH_BATCH) flushSpans();
    },
  };
}
