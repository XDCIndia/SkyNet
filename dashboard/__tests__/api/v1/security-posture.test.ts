/**
 * Tests for the #706 public security posture API surface:
 * GET /api/v1/security/posture — fleet-wide 0-100 score with tier, computed
 * from skynet.nodes + skynet.node_metrics (client identity), optional
 * skynet.node_config_drift (migration 181) and skynet.alerts, snapshotted to
 * skynet.network_security_posture (migration 183). The DB layer is mocked;
 * the scoring math is covered by __tests__/lib/security-posture.test.ts.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { GET } from '@/app/api/v1/security/posture/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const NODE_A = '11111111-1111-1111-1111-111111111111';
const NODE_B = '22222222-2222-2222-1111-111111111111';

function fleetRows() {
  return [
    { node_id: NODE_A, client_type: null, client_version: 'XDC/n1/v2.6.8-stable/linux-amd64/go1.21.5' },
    { node_id: NODE_B, client_type: null, client_version: 'erigon/3.5.2/darwin-arm64/go1.25.7' },
  ];
}

/** Queue the standard happy-path query sequence: fleet, drift, alerts, insert. */
function mockHappyPath() {
  mockQuery
    .mockResolvedValueOnce({ rows: fleetRows() }) // fleet client identities
    .mockResolvedValueOnce({ rows: [{ drifted: 0 }] }) // config drift
    .mockResolvedValueOnce({ rows: [] }) // active alerts
    .mockResolvedValueOnce({ rows: [] }); // snapshot insert
}

describe('GET /api/v1/security/posture (#706)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('returns the score with tier without auth (public dashboard read)', async () => {
    mockHappyPath();

    const res = await GET(createMockRequest('GET', '/api/v1/security/posture'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.score).toBe(100);
    expect(body.data.tier).toBe('excellent');
    expect(body.data.totalNodes).toBe(2);
    expect(body.data.persisted).toBe(true);
    expect(body.data.components.cveExposure.score).toBe(100);
    expect(body.data.history).toBeUndefined();

    const [fleetSql] = mockQuery.mock.calls[0];
    expect(fleetSql).toContain('FROM skynet.nodes');
    const [insertSql, insertParams] = mockQuery.mock.calls[3];
    expect(insertSql).toContain('INSERT INTO skynet.network_security_posture');
    expect(insertParams[0]).toBe(100);
    expect(insertParams[1]).toBe('excellent');
  });

  it('drops the tier when CVE exposure and active alerts degrade the fleet', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          { node_id: NODE_A, client_type: null, client_version: 'Geth/v1.10.5-stable/linux-amd64/go1.16' },
          { node_id: NODE_B, client_type: null, client_version: 'Geth/v1.10.5-stable/linux-amd64/go1.16' },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ drifted: 1 }] })
      .mockResolvedValueOnce({ rows: [{ severity: 'critical', c: 1 }] })
      .mockResolvedValueOnce({ rows: [] });

    const res = await GET(createMockRequest('GET', '/api/v1/security/posture'));
    const body = await res.json();

    expect(res.status).toBe(200);
    // cve: both nodes exploitable => 0. diversity: geth 100% => 0.
    // version currency: both on family latest => 100. drift: 1/2 => 50.
    // alerts: 1 critical => 75.
    // (0*30 + 0*20 + 100*15 + 50*15 + 75*20)/100 = 37.5 => 38 (rounded)
    expect(body.data.score).toBe(38);
    expect(body.data.tier).toBe('critical');
    expect(body.data.components.cveExposure.score).toBe(0);
  });

  it('redistributes weight when the drift table is missing (migration 181)', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: fleetRows() })
      .mockRejectedValueOnce(Object.assign(new Error('relation does not exist'), { code: '42P01' }))
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });

    const res = await GET(createMockRequest('GET', '/api/v1/security/posture'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.components.configDrift.available).toBe(false);
    expect(body.data.components.configDrift.score).toBeNull();
    expect(body.data.score).toBe(100);
  });

  it('reports persisted:false when migration 183 is not applied', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: fleetRows() })
      .mockResolvedValueOnce({ rows: [{ drifted: 0 }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(Object.assign(new Error('relation does not exist'), { code: '42P01' }));

    const res = await GET(createMockRequest('GET', '/api/v1/security/posture'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.persisted).toBe(false);
  });

  it('returns score null and tier unknown for an empty fleet', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ drifted: 0 }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });

    const res = await GET(createMockRequest('GET', '/api/v1/security/posture'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.score).toBeNull();
    expect(body.data.tier).toBe('unknown');
  });

  it('serves the snapshot history when ?history=N is given', async () => {
    mockHappyPath();
    mockQuery.mockResolvedValueOnce({
      rows: [
        { id: '2', score: 92, tier: 'excellent', total_nodes: 2, computed_at: '2026-07-27T00:00:00Z' },
        { id: '1', score: 70, tier: 'fair', total_nodes: 2, computed_at: '2026-07-26T00:00:00Z' },
      ],
    });

    const res = await GET(createMockRequest('GET', '/api/v1/security/posture?history=5'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.history).toHaveLength(2);
    expect(body.data.history[0]).toMatchObject({ id: 2, score: 92, tier: 'excellent', totalNodes: 2 });

    const [historySql, historyParams] = mockQuery.mock.calls[4];
    expect(historySql).toContain('FROM skynet.network_security_posture');
    expect(historyParams[0]).toBe(5);
  });

  it('returns 400 for an out-of-range history filter', async () => {
    const res = await GET(createMockRequest('GET', '/api/v1/security/posture?history=0'));
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});
