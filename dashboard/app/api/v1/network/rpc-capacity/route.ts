import { NextRequest, NextResponse } from 'next/server';
import { query, queryAll } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest, requirePermission } from '@/lib/auth';
import {
  aggregateConsumerUsage,
  aggregateMethodUsage,
  evaluateBurnRate,
  getBurnRateConfig,
  getCuWeights,
  normalizeMeterEvent,
  BURN_RATE_ALERT_FINGERPRINT,
  CONSUMER_NAME_RE,
  MAX_INGEST_BATCH,
  type MeterEventRow,
} from '@/lib/rpc-capacity';

/**
 * /api/v1/network/rpc-capacity — Issue #704
 *
 * GET — CU metering aggregates over skynet.rpc_meter_events (migration 182):
 * per-consumer attribution (CU share, top methods), per-method CU totals and
 * the CU burn rate vs the configured hourly budget
 * (RPC_CU_BUDGET_PER_HOUR). Auth like the other network analytics routes.
 *
 *   window   — 1h | 6h | 24h | 7d (default 24h)
 *   consumer — optional consumer label filter
 *
 * POST — ingest metered RPC calls. Body: { events: [{ consumer, method,
 * ok?, latencyMs?, endpointUrl?, ts? }] } (max 500). CU is always computed
 * server-side from the method weight table (RPC_CU_WEIGHTS overrides
 * DEFAULT_CU_WEIGHTS); invalid events are rejected individually. After
 * ingestion the 1h burn rate is evaluated and a deduped alert is raised in
 * skynet.alerts while the rate is over budget (fingerprint
 * 'rpc-capacity-burn-rate'), resolved on recovery.
 */

const WINDOWS: Record<string, { interval: string; hours: number }> = {
  '1h': { interval: '1 hour', hours: 1 },
  '6h': { interval: '6 hours', hours: 6 },
  '24h': { interval: '24 hours', hours: 24 },
  '7d': { interval: '7 days', hours: 168 },
};

// Hard cap on raw rows aggregated in-process.
const ROW_LIMIT = 200_000;

function isMissingTable(err: any): boolean {
  return typeof err?.message === 'string' && err.message.includes('does not exist');
}

export async function GET(request: NextRequest) {
  try {
    if (!isDashboardReadRequest(request)) {
      const auth = await authenticateRequest(request);
      if (!auth.valid) {
        return authFailureResponse(auth);
      }
    }

    const { searchParams } = new URL(request.url);
    const windowParam = (searchParams.get('window') || '24h').toLowerCase();
    const consumerParam = searchParams.get('consumer');

    const window = WINDOWS[windowParam];
    if (!window) {
      return NextResponse.json(
        { error: 'Invalid window. Allowed: 1h, 6h, 24h, 7d', code: 'INVALID_WINDOW' },
        { status: 400 }
      );
    }

    if (consumerParam !== null && !CONSUMER_NAME_RE.test(consumerParam)) {
      return NextResponse.json(
        { error: 'Invalid consumer label', code: 'INVALID_CONSUMER' },
        { status: 400 }
      );
    }

    const conditions: string[] = ['ts > NOW() - $1::interval'];
    const params: unknown[] = [window.interval];
    if (consumerParam) {
      params.push(consumerParam);
      conditions.push(`consumer = $${params.length}`);
    }

    let rows: MeterEventRow[] = [];
    let storageReady = true;
    try {
      rows = await queryAll(
        `SELECT consumer, method, cu, ok, latency_ms, endpoint_url, ts
           FROM skynet.rpc_meter_events
          WHERE ${conditions.join(' AND ')}
          ORDER BY ts DESC
          LIMIT ${ROW_LIMIT}`,
        params
      );
    } catch (err: any) {
      // Migration 182 not applied yet — degrade gracefully with empty stats.
      if (isMissingTable(err)) {
        storageReady = false;
        rows = [];
      } else {
        throw err;
      }
    }

    const config = getBurnRateConfig();

    return NextResponse.json({
      success: true,
      data: {
        window: windowParam,
        storageReady,
        cuWeights: getCuWeights(),
        consumers: aggregateConsumerUsage(rows),
        methods: aggregateMethodUsage(rows),
        burnRate: evaluateBurnRate(rows, config, window.hours),
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error fetching RPC capacity metering:', error);
    return NextResponse.json(
      { error: 'Failed to fetch RPC capacity metering', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}

// Same fingerprint-upsert convention as the synthetic-check alerts (#686).
const ALERT_UPSERT_SQL = `
  INSERT INTO skynet.alerts
    (severity, title, message, status, fingerprint, triggered_at)
  VALUES ($1, $2, $3, 'active', $4, NOW())
  ON CONFLICT (fingerprint) DO UPDATE SET
    severity = EXCLUDED.severity, message = EXCLUDED.message,
    triggered_at = NOW(), status = 'active'
`;

const ALERT_RESOLVE_SQL = `
  UPDATE skynet.alerts
     SET status = 'resolved', resolved_at = NOW()
   WHERE fingerprint = $1 AND status = 'active'
`;

/**
 * Raise (or keep fresh) the burn-rate alert while over budget, resolve it
 * once the rate drops back under the warning ratio. Never throws — the
 * alerts table may not exist on older databases.
 */
async function syncBurnRateAlert(): Promise<void> {
  try {
    const rows: MeterEventRow[] = await queryAll(
      `SELECT consumer, method, cu, ok, latency_ms, endpoint_url, ts
         FROM skynet.rpc_meter_events
        WHERE ts > NOW() - INTERVAL '1 hour'
        ORDER BY ts DESC
        LIMIT ${ROW_LIMIT}`
    );
    const status = evaluateBurnRate(rows, getBurnRateConfig(), 1);

    if (status.severity === 'ok') {
      await query(ALERT_RESOLVE_SQL, [BURN_RATE_ALERT_FINGERPRINT]);
      return;
    }

    const top = status.topConsumers.map((c) => `${c.consumer} (${c.totalCu} CU)`).join(', ');
    await query(ALERT_UPSERT_SQL, [
      status.severity,
      `RPC capacity burn rate ${status.severity}: ${status.ratio}x budget`,
      `RPC CU burn rate is ${status.rateCuPerHour} CU/h against a budget of ` +
        `${status.budgetCuPerHour} CU/h (${status.ratio}x) over the last hour. ` +
        (top ? `Top consumers: ${top}.` : 'No attributed consumers in the window.'),
      BURN_RATE_ALERT_FINGERPRINT,
    ]);
  } catch (err: any) {
    console.warn('[RpcCapacity] Failed to sync burn-rate alert', {
      message: err?.message ?? String(err),
      code: err?.code,
    });
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authenticateRequest(request);
    if (!auth.valid) {
      return authFailureResponse(auth);
    }
    const denied = requirePermission(auth, 'admin');
    if (denied) return denied;

    let body: any;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json(
        { error: 'Invalid JSON body', code: 'INVALID_BODY' },
        { status: 400 }
      );
    }

    const events = body?.events;
    if (!Array.isArray(events) || events.length === 0) {
      return NextResponse.json(
        { error: 'Body must be { events: [...] } with at least one event', code: 'INVALID_EVENTS' },
        { status: 400 }
      );
    }
    if (events.length > MAX_INGEST_BATCH) {
      return NextResponse.json(
        { error: `Batch too large — max ${MAX_INGEST_BATCH} events`, code: 'BATCH_TOO_LARGE' },
        { status: 400 }
      );
    }

    const weights = getCuWeights();
    const normalized = events.map((e) => normalizeMeterEvent(e, weights));
    const valid = normalized.filter((e): e is NonNullable<typeof e> => e !== null);
    const rejected = normalized.length - valid.length;

    let accepted = 0;
    let storageReady = true;
    // #969: was one round-trip per event (up to MAX_INGEST_BATCH=500 per
    // POST) — batched into a single multi-row INSERT so a full batch costs
    // one query instead of up to 500. Values are still fully parameterized
    // ($1.. per column per row); only placeholder positions are interpolated.
    if (valid.length > 0) {
      const cols = 7;
      const placeholders: string[] = [];
      const values: unknown[] = [];
      valid.forEach((e, i) => {
        const base = i * cols;
        placeholders.push(
          `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7})`
        );
        values.push(e.ts, e.consumer, e.method, e.cu, e.ok, e.latencyMs, e.endpointUrl);
      });
      try {
        await query(
          `INSERT INTO skynet.rpc_meter_events
             (ts, consumer, method, cu, ok, latency_ms, endpoint_url)
           VALUES ${placeholders.join(', ')}`,
          values
        );
        accepted = valid.length;
      } catch (err: any) {
        // Migration 182 not applied yet — report storage as unavailable
        // instead of silently dropping the batch.
        if (isMissingTable(err)) {
          storageReady = false;
        } else {
          throw err;
        }
      }
    }

    if (storageReady && accepted > 0) {
      await syncBurnRateAlert();
    }

    return NextResponse.json({
      success: storageReady,
      data: { accepted, rejected, storageReady },
    }, { status: storageReady ? 200 : 503 });
  } catch (error: any) {
    console.error('Error ingesting RPC meter events:', error);
    return NextResponse.json(
      { error: 'Failed to ingest RPC meter events', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
