import { NextRequest, NextResponse } from 'next/server';
import { query, queryAll } from '@/lib/db';
import { authenticateRequest, unauthorizedResponse, authFailureResponse, isDashboardReadRequest, requirePermission } from '@/lib/auth';
import {
  aggregateEndpointUsage,
  aggregateKeyUsage,
  evaluateQuota,
  getQuotaConfig,
  normalizeUsageEvent,
  KEY_LABEL_RE,
  MAX_INGEST_BATCH,
  QUOTA_ALERT_FINGERPRINT,
  type UsageEventRow,
} from '@/lib/api-usage';

/**
 * /api/v1/developer/usage — Issue #670
 *
 * GET — per-key API usage aggregates over skynet.api_usage_events
 * (migration 202): per-key requests/error-rate/latency percentiles with top
 * endpoints, a per-endpoint breakdown, and trailing-30-day quota usage vs
 * API_USAGE_MONTHLY_QUOTA. Auth like the other analytics routes.
 *
 *   window — 1h | 24h | 7d | 30d (default 24h)
 *   key    — optional key-label filter
 *
 * #883: `storageReady` (below) only distinguishes "migration 200 hasn't run
 * yet" (table missing) from "the table exists". It does NOT distinguish
 * "the table exists and has real history but nothing in this window" from
 * "the table exists but nothing has EVER written to it" — which is the
 * live production state: the ingest handler at POST /api/v1/developer/usage
 * exists, but nothing calls it (see #887 item 1). With zero rows ever,
 * `keys: []` and `quota.severity: 'ok'` used to read as "no usage this
 * window, every key comfortably under quota" — a fabricated healthy
 * verdict computed from a metering pipeline that has never ingested a
 * single event. `measured`/`unmeasuredReason` (an all-time existence
 * check, no time window) disclose that distinctly from `storageReady`.
 *

 * POST — ingest metered API calls. Body: { events: [{ keyLabel, endpoint,
 * method, statusCode, ok?, latencyMs?, ts? }] } (max 500). Invalid events
 * are rejected individually. After ingestion the trailing-30-day per-key
 * counts are evaluated against the monthly quota and a deduped alert is
 * raised in skynet.alerts while any key is over the warning ratio
 * (fingerprint 'api-usage-quota'), resolved on recovery.
 */

const WINDOWS: Record<string, string> = {
  '1h': '1 hour',
  '24h': '24 hours',
  '7d': '7 days',
  '30d': '30 days',
};

// Hard cap on raw rows aggregated in-process.
const ROW_LIMIT = 200_000;

function isMissingTable(err: any): boolean {
  return typeof err?.message === 'string' && err.message.includes('does not exist');
}

/** Trailing-30-day per-key request counts, for quota evaluation. */
async function queryMonthlyCounts(): Promise<Map<string, number>> {
  const rows: { key_label: string; requests: string | number }[] = await queryAll(
    `SELECT key_label, COUNT(*) AS requests
       FROM skynet.api_usage_events
      WHERE ts > NOW() - INTERVAL '30 days'
      GROUP BY key_label`
  );
  return new Map(rows.map((r) => [r.key_label, Number(r.requests)]));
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
    const keyParam = searchParams.get('key');

    const window = WINDOWS[windowParam];
    if (!window) {
      return NextResponse.json(
        { error: 'Invalid window. Allowed: 1h, 24h, 7d, 30d', code: 'INVALID_WINDOW' },
        { status: 400 }
      );
    }

    if (keyParam !== null && !KEY_LABEL_RE.test(keyParam)) {
      return NextResponse.json(
        { error: 'Invalid key label', code: 'INVALID_KEY_LABEL' },
        { status: 400 }
      );
    }

    const conditions: string[] = ['ts > NOW() - $1::interval'];
    const params: unknown[] = [window];
    if (keyParam) {
      params.push(keyParam);
      conditions.push(`key_label = $${params.length}`);
    }

    let rows: UsageEventRow[] = [];
    let storageReady = true;
    let quota = evaluateQuota(new Map());
    let hasEverRecorded = false;
    try {
      rows = await queryAll(
        `SELECT key_label, endpoint, method, status_code, ok, latency_ms, ts
           FROM skynet.api_usage_events
          WHERE ${conditions.join(' AND ')}
          ORDER BY ts DESC
          LIMIT ${ROW_LIMIT}`,
        params
      );
      quota = evaluateQuota(await queryMonthlyCounts(), getQuotaConfig());
      // #883: all-time existence check (no time window) — distinguishes
      // "nothing has ever been ingested" from "nothing new in this window
      // / this 30-day quota period", which the two queries above cannot.
      const everRecordedResult = await query(
        `SELECT EXISTS (SELECT 1 FROM skynet.api_usage_events) as has_ever_recorded`
      );
      hasEverRecorded = everRecordedResult.rows[0]?.has_ever_recorded === true;
    } catch (err: any) {
      // Migration 200 not applied yet — degrade gracefully with empty stats.
      if (isMissingTable(err)) {
        storageReady = false;
        rows = [];
      } else {
        throw err;
      }
    }

    return NextResponse.json({
      success: true,
      data: {
        window: windowParam,
        storageReady,
        measured: hasEverRecorded,
        ...(hasEverRecorded
          ? {}
          : {
              unmeasuredReason:
                'no writer for skynet.api_usage_events: the ingest handler (POST ' +
                '/api/v1/developer/usage) exists but nothing calls it yet (see #887 item 1), ' +
                'so keys/endpoints/quota below are not a measured "no usage" reading.',
            }),
        keys: aggregateKeyUsage(rows),
        endpoints: aggregateEndpointUsage(rows),
        quota,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error: any) {
    console.error('Error fetching API usage metering:', error);
    return NextResponse.json(
      { error: 'Failed to fetch API usage metering', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}

// Same fingerprint-upsert convention as the RPC-capacity alerts (#704).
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
 * Raise (or keep fresh) the quota alert while any key is at or above the
 * warning ratio, resolve it once every key drops back under. Never throws —
 * the alerts table may not exist on older databases.
 */
async function syncQuotaAlert(): Promise<void> {
  try {
    const status = evaluateQuota(await queryMonthlyCounts(), getQuotaConfig());

    if (status.severity === 'ok') {
      await query(ALERT_RESOLVE_SQL, [QUOTA_ALERT_FINGERPRINT]);
      return;
    }

    const top = status.keys
      .slice(0, 5)
      .map((k) => `${k.keyLabel} (${k.requests}/${k.quota})`)
      .join(', ');
    await query(ALERT_UPSERT_SQL, [
      status.severity,
      `API usage quota ${status.severity}: ${status.keys.length} key(s) over ${Math.round(
        status.warningRatio * 100
      )}% of monthly quota`,
      `Monthly API usage quota (${status.monthlyQuota} requests / 30 days) is at or above the ` +
        `${status.severity} threshold for ${status.keys.length} key(s). Affected: ${top}.`,
      QUOTA_ALERT_FINGERPRINT,
    ]);
  } catch (err: any) {
    console.warn('[ApiUsage] Failed to sync quota alert', {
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

    const normalized = events.map((e) => normalizeUsageEvent(e));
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
        values.push(e.ts, e.keyLabel, e.endpoint, e.method, e.statusCode, e.ok, e.latencyMs);
      });
      try {
        await query(
          `INSERT INTO skynet.api_usage_events
             (ts, key_label, endpoint, method, status_code, ok, latency_ms)
           VALUES ${placeholders.join(', ')}`,
          values
        );
        accepted = valid.length;
      } catch (err: any) {
        // Migration 200 not applied yet — report storage as unavailable
        // instead of silently dropping the batch.
        if (isMissingTable(err)) {
          storageReady = false;
        } else {
          throw err;
        }
      }
    }

    if (storageReady && accepted > 0) {
      await syncQuotaAlert();
    }

    return NextResponse.json({
      success: storageReady,
      data: { accepted, rejected, storageReady },
    }, { status: storageReady ? 200 : 503 });
  } catch (error: any) {
    console.error('Error ingesting API usage events:', error);
    return NextResponse.json(
      { error: 'Failed to ingest API usage events', code: 'INTERNAL_ERROR' },
      { status: 500 }
    );
  }
}
