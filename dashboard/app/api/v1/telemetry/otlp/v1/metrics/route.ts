/**
 * POST /api/v2/telemetry/otlp/v1/metrics — Issue #634
 * OTLP/HTTP+JSON metrics receiver.
 *
 * Lets operators point an OpenTelemetry collector (otlphttp exporter) or a
 * Besu OTLP exporter straight at SkyNet — no SkyNet agent required.
 * Authenticated with the existing API keys (`metrics:write` scope; legacy
 * `metrics` accepted), bound to a registered node (key's node_id, or
 * `x-node-id` for master keys), and mapped through the curated XDC metric
 * schema (lib/ingest/metric-map.ts) into skynet.node_metrics. Unmapped
 * metrics are dropped with a logged sample — never stored raw.
 *
 * Content-Type: application/json (OTLP JSON mapping). Protobuf payloads are
 * rejected with 415 — use JSON here or the Prometheus remote-write endpoint
 * (/api/v2/telemetry/prom/write) for a compressed binary path.
 */

import { NextRequest, NextResponse } from 'next/server';
import { parseOtlpMetrics, OtlpParseError } from '@/lib/ingest/otlp';
import { authenticateIngest, enforceIngestLimits } from '@/lib/ingest/request-guard';
import { resolveMetricsNode, ingestMetricSamples, NodeUnresolvedError } from '@/lib/ingest/persist';
import { logger } from '@/lib/logger';

export async function POST(req: NextRequest): Promise<NextResponse> {
  const gate = await authenticateIngest(req);
  if (!gate.ok) return gate.res;
  const { ctx } = gate;

  const contentType = req.headers.get('content-type') ?? '';
  if (contentType.includes('application/x-protobuf')) {
    return NextResponse.json(
      { error: 'OTLP protobuf not supported; send application/json or use /api/v2/telemetry/prom/write', code: 'UNSUPPORTED_MEDIA_TYPE' },
      { status: 415 }
    );
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON', code: 'BAD_REQUEST' }, { status: 400 });
  }

  let samples;
  try {
    samples = parseOtlpMetrics(body);
  } catch (err) {
    if (err instanceof OtlpParseError) {
      return NextResponse.json({ error: err.message, code: 'BAD_REQUEST' }, { status: 400 });
    }
    throw err;
  }

  const nodeParam = req.headers.get('x-node-id') ?? req.nextUrl.searchParams.get('nodeId') ?? undefined;

  const limited = enforceIngestLimits(ctx, `otlp:${ctx.auth.nodeId ?? nodeParam ?? 'master'}`, samples.length);
  if (limited) return limited;

  try {
    const nodeUuid = await resolveMetricsNode(ctx.auth.nodeId, nodeParam);
    const result = await ingestMetricSamples(nodeUuid, samples, 'otlp');
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof NodeUnresolvedError) {
      return NextResponse.json({ error: err.message, code: 'NODE_UNRESOLVED' }, { status: 409 });
    }
    logger.error('[OTLP] Ingest failed', { err });
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
