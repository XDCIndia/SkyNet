/**
 * #883 — GET /api/v1/peers/intelligence read skynet.peer_snapshots (populated
 * exclusively by the Go agent's admin_peers probe, ~3 of 851 fleet nodes
 * today) and, with 0 rows fleet-wide, rendered a *confident, positive*
 * geographic-concentration verdict — `geo.level: 'low'` ("low concentration
 * risk") — computed from zero peers. That is worse than an empty list: an
 * empty array is self-evidently empty, `level: 'low'` reads as a real
 * measurement. Fixed by:
 *   - lib/peer-intelligence.ts's computeGeoConcentration() now reports
 *     `measured: false, level: null` instead of defaulting to 'low' when
 *     there are zero peers to compute a distribution over.
 *   - This route adds an all-time existence check (EXISTS, no time window)
 *     on skynet.peer_snapshots and reports a whole-response
 *     `measured`/`unmeasuredReason` naming the actual cause (agent
 *     coverage, not "no data").
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { GET } from '@/app/api/v1/peers/intelligence/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

function mockIntelligenceQueries(
  overrides: Partial<{
    hasEverRecorded: boolean;
    nodes: object[];
    current: object[];
    history: object[];
  }> = {}
) {
  const {
    hasEverRecorded = false,
    nodes = [{ id: 'node-1', name: 'alpha' }],
    current = [],
    history = [],
  } = overrides;

  mockQuery
    .mockResolvedValueOnce({ rows: [{ has_ever_recorded: hasEverRecorded }] }) // everRecordedResult
    .mockResolvedValueOnce({ rows: nodes }) // nodesResult
    .mockResolvedValueOnce({ rows: current }) // currentResult
    .mockResolvedValueOnce({ rows: history }); // historyResult
}

describe('GET /api/v1/peers/intelligence — measured/unmeasured contract (#883)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('reports measured: false with a reason naming agent coverage when peer_snapshots has never been written', async () => {
    mockIntelligenceQueries({ hasEverRecorded: false });
    const req = createMockRequest('GET', '/api/v1/peers/intelligence');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.measured).toBe(false);
    expect(body.unmeasuredReason).toMatch(/agent-monitored/);
    expect(body.unmeasuredReason).toMatch(/peer_snapshots/);
  });

  it('never reports a fabricated geo.level when there is no peer data (the #883 fabricated-number case)', async () => {
    mockIntelligenceQueries({ hasEverRecorded: false });
    const req = createMockRequest('GET', '/api/v1/peers/intelligence');
    const res = await GET(req);
    const body = await res.json();

    // Before the fix: geo.hhi=0 over zero peers fell through into a
    // hardcoded 'low' — a confident "low concentration risk" verdict
    // computed from no data whatsoever.
    expect(body.geo.measured).toBe(false);
    expect(body.geo.level).toBeNull();
    expect(body.geo.unmeasuredReason).toBeDefined();
  });

  it('reports measured: true (no unmeasuredReason) once peer_snapshots has ever recorded a row, even if this window is empty', async () => {
    mockIntelligenceQueries({ hasEverRecorded: true });
    const req = createMockRequest('GET', '/api/v1/peers/intelligence');
    const res = await GET(req);
    const body = await res.json();

    expect(body.measured).toBe(true);
    expect(body.unmeasuredReason).toBeUndefined();
    // Still no fabricated verdict for genuinely zero peers in this window —
    // that is 'empty', not a synthesized 'low'.
    expect(body.geo.level).toBeNull();
    expect(body.geo.measured).toBe(false);
  });

  it('reports a real geo.level once peer_snapshots has current-window data', async () => {
    mockIntelligenceQueries({
      hasEverRecorded: true,
      current: [
        {
          node_id: 'node-1',
          node_name: 'alpha',
          peer_enode: 'enode://aaa',
          peer_name: 'peer-a',
          client_version: 'XDC/v1.0',
          protocols: ['eth/68'],
          direction: 'outbound',
          latency_ms: 40,
          country: 'DE',
          city: 'Berlin',
        },
      ],
    });
    const req = createMockRequest('GET', '/api/v1/peers/intelligence');
    const res = await GET(req);
    const body = await res.json();

    // A single peer is, by construction, 100% concentrated in one country
    // (hhi=1) — a real 'high' verdict, backed by actual data.
    expect(body.geo.measured).toBe(true);
    expect(body.geo.level).toBe('high');
    expect(body.geo.unmeasuredReason).toBeUndefined();
  });

  it('queries all-time existence with no time window (EXISTS, not a windowed COUNT)', async () => {
    mockIntelligenceQueries();
    const req = createMockRequest('GET', '/api/v1/peers/intelligence');
    await GET(req);
    const everRecordedCall = mockQuery.mock.calls[0] as [string, unknown[] | undefined];
    expect(everRecordedCall[0]).toMatch(/EXISTS\s*\(\s*SELECT 1 FROM skynet\.peer_snapshots\s*\)/i);
    expect(everRecordedCall[0]).not.toMatch(/INTERVAL/i);
  });
});
