/**
 * lib/ingest/otlp.ts — OTLP/HTTP+JSON metrics payload parser (#634)
 *
 * Accepts an `ExportMetricsServiceRequest` in the OTLP JSON mapping
 * (https://opentelemetry.io/docs/specs/otlp/#json-protobuf-encoding) and
 * flattens it into IngestSample[] for the curated mapping layer
 * (lib/ingest/metric-map.ts). Protobuf payloads are out of scope — the route
 * rejects `application/x-protobuf` with 415 and points operators at the JSON
 * content type (or at the Prometheus remote-write endpoint).
 *
 * Only gauge and sum data points carry values we map; histogram /
 * exponential-histogram / summary points are flattened away by the mapping
 * layer's drop policy (never stored raw).
 */

import type { IngestSample } from './metric-map';

export class OtlpParseError extends Error {}

function asNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function nanoToMs(v: unknown): number | null {
  const n = asNumber(v);
  return n == null ? null : Math.floor(n / 1e6);
}

interface OtlpDataPoint {
  asInt?: number | string;
  asDouble?: number;
  timeUnixNano?: string | number;
}

function flattenDataPoints(points: unknown, metricName: string, out: IngestSample[]): void {
  if (!Array.isArray(points)) return;
  for (const p of points as OtlpDataPoint[]) {
    if (p == null || typeof p !== 'object') continue;
    const value = asNumber(p.asDouble) ?? asNumber(p.asInt);
    if (value == null) continue;
    out.push({ name: metricName, value, timeMs: nanoToMs(p.timeUnixNano) });
  }
}

/**
 * Parse an OTLP/HTTP+JSON ExportMetricsServiceRequest body.
 * Throws OtlpParseError on structurally invalid payloads.
 */
export function parseOtlpMetrics(body: unknown): IngestSample[] {
  if (body == null || typeof body !== 'object' || Array.isArray(body)) {
    throw new OtlpParseError('OTLP payload must be a JSON object');
  }
  const resourceMetrics = (body as { resourceMetrics?: unknown }).resourceMetrics;
  if (resourceMetrics == null) return [];
  if (!Array.isArray(resourceMetrics)) {
    throw new OtlpParseError('resourceMetrics must be an array');
  }

  const out: IngestSample[] = [];
  for (const rm of resourceMetrics) {
    const scopeMetrics = (rm as { scopeMetrics?: unknown })?.scopeMetrics;
    if (!Array.isArray(scopeMetrics)) continue;
    for (const sm of scopeMetrics) {
      const metrics = (sm as { metrics?: unknown })?.metrics;
      if (!Array.isArray(metrics)) continue;
      for (const m of metrics) {
        const name = (m as { name?: unknown })?.name;
        if (typeof name !== 'string' || name === '') continue;
        const gauge = (m as { gauge?: { dataPoints?: unknown } }).gauge;
        const sum = (m as { sum?: { dataPoints?: unknown } }).sum;
        if (gauge) flattenDataPoints(gauge.dataPoints, name, out);
        else if (sum) flattenDataPoints(sum.dataPoints, name, out);
        // histogram / exponentialHistogram / summary: left for the drop policy
      }
    }
  }
  return out;
}
