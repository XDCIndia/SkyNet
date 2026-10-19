/**
 * POST /api/v2/telemetry/prom/write — Issue #634
 * Prometheus remote-write receiver.
 *
 * Operators point `prometheus.yml` `remote_write` (or an OTel collector with
 * the prometheusremotewrite exporter) straight at SkyNet. The body is a
 * snappy-block-compressed protobuf `prompb.WriteRequest`, decoded in pure TS
 * (lib/ingest/remote-write.ts — no native/protobuf dependency in Next.js).
 * Auth, node binding, quotas, and the curated mapping into
 * skynet.node_metrics are identical to the OTLP endpoint.
 */

import { NextRequest, NextResponse } from 'next/server';
import { decodeRemoteWriteBody, RemoteWriteDecodeError } from '@/lib/ingest/remote-write';
import { authenticateIngest, enforceBatchCap, enforceKeyQuota } from '@/lib/ingest/request-guard';
import { resolveMetricsNode, ingestMetricSamples, NodeUnresolvedError } from '@/lib/ingest/persist';
import { logger } from '@/lib/logger';

const MAX_BODY_BYTES = 10 * 1024 * 1024;
const tooLarge = () =>
  NextResponse.json({ error: 'Body too large', code: 'PAYLOAD_TOO_LARGE', limit: MAX_BODY_BYTES }, { status: 413 });

export async function POST(req: NextRequest): Promise<NextResponse> {
  const gate = await authenticateIngest(req);
  if (!gate.ok) return gate.res;
  const { ctx } = gate;

  if (Number(req.headers.get('content-length')) > MAX_BODY_BYTES) return tooLarge();

  const nodeParam = req.headers.get('x-node-id') ?? req.nextUrl.searchParams.get('nodeId') ?? undefined;

  // Quota first: it needs no sample count, so a bad/oversized body can't skip it.
  const limited = enforceKeyQuota(ctx, `prom:${ctx.auth.nodeId ?? nodeParam ?? 'master'}`);
  if (limited) return limited;

  let compressed: Uint8Array;
  try {
    compressed = new Uint8Array(await req.arrayBuffer());
  } catch {
    return NextResponse.json({ error: 'Unreadable body', code: 'BAD_REQUEST' }, { status: 400 });
  }
  if (compressed.length > MAX_BODY_BYTES) return tooLarge(); // chunked / missing content-length

  let samples;
  try {
    samples = decodeRemoteWriteBody(compressed);
  } catch (err) {
    if (err instanceof RemoteWriteDecodeError) {
      return NextResponse.json(
        { error: `Invalid remote-write body: ${err.message}`, code: 'BAD_REQUEST' },
        { status: 400 }
      );
    }
    throw err;
  }

  const capped = enforceBatchCap(ctx, samples.length);
  if (capped) return capped;

  try {
    const nodeUuid = await resolveMetricsNode(ctx.auth.nodeId, nodeParam);
    const result = await ingestMetricSamples(nodeUuid, samples, 'prom-remote-write');
    // Prometheus treats any 2xx as success; a JSON summary aids debugging.
    return NextResponse.json({ ok: true, ...result });
  } catch (err) {
    if (err instanceof NodeUnresolvedError) {
      return NextResponse.json({ error: err.message, code: 'NODE_UNRESOLVED' }, { status: 409 });
    }
    logger.error('[PromRemoteWrite] Ingest failed', { err });
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
