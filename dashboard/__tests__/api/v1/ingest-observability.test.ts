/**
 * Tests for the #685 ingest observability API surface:
 *   GET /api/v1/ingest/traces — recent ingest traces + per-stage latency
 *     summary from skynet.ingest_traces (migration 189).
 *   GET /api/v1/ingest/audit  — data-quality findings from
 *     skynet.ingest_audit_findings plus active 'ingest_audit' alert count.
 * The DB layer is mocked; detection math is covered by
 * __tests__/lib/ingest-audit.test.ts.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { GET as getTraces } from '@/app/api/v1/ingest/traces/route';
import { GET as getAudit } from '@/app/api/v1/ingest/audit/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const TRACE_ROW = {
  id: '11',
  trace_id: 'abc123',
  event: 'block',
  node_name: 'alpha',
  chain_id: 50,
  started_at: '2026-07-27T00:00:00.000Z',
  duration_ms: 42,
  ok: true,
  error: null,
  spans: [
    { stage: 'parse', startOffsetMs: 0, durationMs: 2, ok: true },
    { stage: 'db_persist', startOffsetMs: 2, durationMs: 38, ok: true },
  ],
};

describe('GET /api/v1/ingest/traces (#685)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('returns traces with a per-stage latency summary', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [TRACE_ROW] });

    const res = await getTraces(createMockRequest('GET', '/api/v1/ingest/traces'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.available).toBe(true);
    expect(body.data.count).toBe(1);
    expect(body.data.traces[0]).toMatchObject({
      traceId: 'abc123',
      event: 'block',
      nodeName: 'alpha',
      durationMs: 42,
    });
    expect(body.data.traces[0].spans).toHaveLength(2);

    const stages = body.data.stageStats.map((s: { stage: string }) => s.stage);
    expect(stages).toEqual(['parse', 'db_persist', 'total']);
    const total = body.data.stageStats.find((s: { stage: string }) => s.stage === 'total');
    expect(total.maxMs).toBe(42);

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('FROM skynet.ingest_traces');
    expect(params[params.length - 1]).toBe(50); // default limit
  });

  it('applies node/event/minDuration filters', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const res = await getTraces(
      createMockRequest('GET', '/api/v1/ingest/traces?node=alpha&event=block&minDurationMs=100&limit=10')
    );
    expect(res.status).toBe(200);

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('node_name = $2');
    expect(sql).toContain('event = $3');
    expect(sql).toContain('duration_ms >= $4');
    expect(params).toEqual(['60', 'alpha', 'block', 100, 10]);
  });

  it('rejects invalid limit and minDurationMs', async () => {
    const badLimit = await getTraces(createMockRequest('GET', '/api/v1/ingest/traces?limit=0'));
    expect(badLimit.status).toBe(400);
    const badDuration = await getTraces(
      createMockRequest('GET', '/api/v1/ingest/traces?minDurationMs=-5')
    );
    expect(badDuration.status).toBe(400);
  });

  it('degrades to available:false when migration 189 is missing', async () => {
    mockQuery.mockRejectedValueOnce(
      Object.assign(new Error('relation does not exist'), { code: '42P01' })
    );

    const res = await getTraces(createMockRequest('GET', '/api/v1/ingest/traces'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.available).toBe(false);
    expect(body.data.traces).toEqual([]);
  });
});

describe('GET /api/v1/ingest/audit (#685)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('returns recent findings with the active alert count and thresholds', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: '3',
            kind: 'silent_node',
            severity: 'warning',
            node_id: 'n1',
            node_name: 'alpha',
            title: 'Node stopped reporting: alpha',
            detail: '...',
            meta: {},
            detected_at: '2026-07-27T00:00:00.000Z',
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ c: 2 }] });

    const res = await getAudit(createMockRequest('GET', '/api/v1/ingest/audit'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.available).toBe(true);
    expect(body.data.count).toBe(1);
    expect(body.data.findings[0]).toMatchObject({ kind: 'silent_node', nodeName: 'alpha' });
    expect(body.data.activeAlerts).toBe(2);
    expect(body.data.thresholds.silentWindowMs).toBeGreaterThan(0);

    const [findingsSql] = mockQuery.mock.calls[0];
    expect(findingsSql).toContain('FROM skynet.ingest_audit_findings');
    const [alertsSql, alertsParams] = mockQuery.mock.calls[1];
    expect(alertsSql).toContain('FROM skynet.alerts');
    expect(alertsParams[0]).toBe('ingest_audit');
  });

  it('degrades to available:false when migration 189 is missing', async () => {
    mockQuery.mockRejectedValueOnce(
      Object.assign(new Error('relation does not exist'), { code: '42P01' })
    );

    const res = await getAudit(createMockRequest('GET', '/api/v1/ingest/audit'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.available).toBe(false);
    expect(body.data.findings).toEqual([]);
  });

  it('rejects an out-of-range hours window', async () => {
    const res = await getAudit(createMockRequest('GET', '/api/v1/ingest/audit?hours=999'));
    expect(res.status).toBe(400);
  });
});
