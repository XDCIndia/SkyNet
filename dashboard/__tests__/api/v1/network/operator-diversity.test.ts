/**
 * Tests for issue #646 — GET /api/v1/network/operator-diversity.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/network/operator-diversity/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

const OWNER_A = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET /api/v1/network/operator-diversity (#646)', () => {
  it('returns an empty report when nothing is reporting', async () => {
    mockQuery
      .mockResolvedValueOnce({ reg: 'skynet.operators' }) // registry probe
      .mockResolvedValueOnce([]) // v_stats_nodes
      .mockResolvedValueOnce([]) // masternode_snapshots owners
      .mockResolvedValueOnce([]); // attributions join

    const req = createMockRequest('GET', '/api/v1/network/operator-diversity', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.persisted).toBe(true);
    expect(data.data.diversity.totalNodes).toBe(0);
    expect(data.data.diversity.operatorCount).toBe(0);
    expect(data.data.attributions).toEqual([]);
  });

  it('attributes nodes via owners + manual rows and computes operator-weighted metrics', async () => {
    mockQuery
      .mockResolvedValueOnce({ reg: 'skynet.operators' }) // registry probe
      .mockResolvedValueOnce([
        { name: 'acme-1', coinbase: '0xcccccccccccccccccccccccccccccccccccccccc', node_ip: '203.0.113.7', client_type: 'xdc' },
        { name: 'acme-2', coinbase: null, node_ip: '203.0.113.9', client_type: 'xdc' },
        { name: 'solo', coinbase: null, node_ip: '198.51.100.2', client_type: 'besu' },
      ])
      .mockResolvedValueOnce([
        { address: '0xcccccccccccccccccccccccccccccccccccccccc', owner: OWNER_A },
      ])
      .mockResolvedValueOnce([
        {
          node_key: 'acme-1',
          slug: 'acme',
          name: 'ACME Hosting',
          source: 'manual',
          confidence: '1.000',
          note: null,
        },
      ]);

    const req = createMockRequest('GET', '/api/v1/network/operator-diversity', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);

    const { diversity, attributions } = data.data;
    expect(diversity.totalNodes).toBe(3);
    // acme-1 manual; acme-2 inherits via the ip heuristic cluster
    // (same /24, same client, same name base); solo stays unattributed.
    expect(diversity.attributedCount).toBe(2);
    expect(diversity.unattributedCount).toBe(1);
    expect(diversity.operatorCount).toBe(1);
    expect(diversity.topOperator).toMatchObject({ key: 'acme', nodeCount: 2, share: 1 });

    const acme2 = attributions.find((a: any) => a.nodeKey === 'acme-2');
    expect(acme2).toMatchObject({ operator: 'acme', source: 'ip_heuristic', registered: true });
    const solo = attributions.find((a: any) => a.nodeKey === 'solo');
    expect(solo.operator).toBeNull();
  });

  it('still computes heuristic attributions when migration 160 is missing', async () => {
    mockQuery
      .mockResolvedValueOnce({ reg: null }) // registry probe — no table
      .mockResolvedValueOnce([
        { name: 'n-1', coinbase: '0xcccccccccccccccccccccccccccccccccccccccc', node_ip: null, client_type: null },
        { name: 'n-2', coinbase: '0xcccccccccccccccccccccccccccccccccccccccc', node_ip: null, client_type: null },
      ])
      .mockResolvedValueOnce([]) // owners
      .mockRejectedValueOnce({ code: '42P01', message: 'relation does not exist' }); // attributions

    const req = createMockRequest('GET', '/api/v1/network/operator-diversity', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.data.persisted).toBe(false);
    expect(data.data.diversity.operatorCount).toBe(1);
    expect(data.data.attributions[0]).toMatchObject({
      source: 'coinbase',
      registered: false,
    });
  });

  it('returns 500 when the input queries fail', async () => {
    mockQuery
      .mockResolvedValueOnce({ reg: 'skynet.operators' })
      .mockRejectedValueOnce(new Error('connection refused'));

    const req = createMockRequest('GET', '/api/v1/network/operator-diversity', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(500);
    expect(data.success).toBe(false);
  });
});
