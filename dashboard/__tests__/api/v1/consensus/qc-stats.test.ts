/**
 * Tests for GET /api/v1/consensus/qc-stats (#883)
 *
 * skynet.qc_metrics is a confirmed no-writer gap table
 * (__tests__/lib/table-writer-guard.test.ts): 0 rows, no writer anywhere in
 * the repo. Before this fix, when both skynet.qc_metrics and its
 * node_metrics.qc_valid fallback returned no rows, the route defaulted to
 * `latestQCValid: false, signatureCount: 0, thresholdRequired: 0, qcRate: 0`
 * — rendered by app/dashboard/consensus/page.tsx as a red XCircle ("QC
 * failing") and "0% success rate", both fabricated verdicts read off the
 * total absence of any data source, not a real consensus failure. This is
 * the same defect class #850/#883 fixed for
 * app/api/v1/consensus/health-score/route.ts's qcValidity component and
 * services/consensus-war-room.ts's getHealthState() — this sibling endpoint
 * (reading the identical table) never got the same treatment.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { GET } from '@/app/api/v1/consensus/qc-stats/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const qcRow = {
  block_number: '12345',
  qc_valid: true,
  signature_count: 80,
  threshold_required: 73,
  time_to_qc_ms: 150,
  collected_at: new Date().toISOString(),
};

function mockQcStatsQueries(
  overrides: Partial<{
    latest: object[];
    recent: object[];
    avg: object[];
    fallback: object[];
  }> = {}
) {
  const {
    latest = [qcRow],
    recent = [qcRow],
    avg = [{ avg_time_to_qc: '150', valid_count: '9', total_count: '10' }],
    fallback,
  } = overrides;

  mockQuery
    .mockResolvedValueOnce({ rows: latest }) // latestResult
    .mockResolvedValueOnce({ rows: recent }) // recentResult
    .mockResolvedValueOnce({ rows: avg }); // avgResult

  // The route only issues the node_metrics fallback query when latestResult
  // came back empty (stats.latestBlock === 0 after the primary branch).
  if (latest.length === 0 && fallback !== undefined) {
    mockQuery.mockResolvedValueOnce({ rows: fallback });
  }
}

describe('GET /api/v1/consensus/qc-stats — measured/unmeasured contract (#883)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('reports measured: true with real data from skynet.qc_metrics', async () => {
    mockQcStatsQueries();
    const req = createMockRequest('GET', '/api/v1/consensus/qc-stats');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.data.measured).toBe(true);
    expect(body.data.unmeasuredReason).toBeUndefined();
    expect(body.data.latestBlock).toBe(12345);
  });

  it('reports measured: false with a reason naming the actual cause when both qc_metrics and the node_metrics fallback are empty', async () => {
    mockQcStatsQueries({ latest: [], recent: [], avg: [{ avg_time_to_qc: null, valid_count: '0', total_count: '0' }], fallback: [] });
    const req = createMockRequest('GET', '/api/v1/consensus/qc-stats');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.data.measured).toBe(false);
    expect(body.data.unmeasuredReason).toMatch(/skynet\.qc_metrics is empty/);
    // #850's exact failure mode, mirrored for qc_metrics: latestQCValid must
    // not be presented as a genuine "QC invalid" reading (a false failure)
    // when there is no data source to measure at all.
    expect(body.data.latestQCValid).toBe(false);
    expect(body.data.qcRate).toBe(0);
  });

  it('reports measured: true when qc_metrics is empty but the node_metrics fallback has real data', async () => {
    mockQcStatsQueries({
      latest: [],
      recent: [],
      avg: [{ avg_time_to_qc: null, valid_count: '0', total_count: '0' }],
      fallback: [
        {
          block_height: '999',
          qc_valid: true,
          qc_signatures: 70,
          qc_threshold: 73,
          collected_at: new Date().toISOString(),
        },
      ],
    });
    const req = createMockRequest('GET', '/api/v1/consensus/qc-stats');
    const res = await GET(req);
    const body = await res.json();

    expect(body.data.measured).toBe(true);
    expect(body.data.unmeasuredReason).toBeUndefined();
    expect(body.data.latestBlock).toBe(999);
  });
});
