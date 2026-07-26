import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET } from '@/app/api/v1/network/concentration/route';
import { createMockRequest, mockQuery } from '@/lib/test-utils';

describe('GET /api/v1/network/concentration (#644)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns an empty report when nothing is reporting', async () => {
    // collectHostingInputs: fleet nodes, then peer snapshots.
    mockQuery
      .mockResolvedValueOnce([]) // skynet.nodes
      .mockResolvedValueOnce([]); // skynet.peer_snapshots

    const req = createMockRequest('GET', '/api/v1/network/concentration', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.available).toBe(true);
    expect(data.data.fleet.asn.total).toBe(0);
    expect(data.data.peers.provider.total).toBe(0);
    expect(data.data.contraScore.score).toBe(0);
  });

  it('computes per-provider and per-ASN concentration from live inputs', async () => {
    mockQuery
      .mockResolvedValueOnce([
        { asn: 16509, asn_name: 'AMAZON-02', hosting_provider: 'Amazon AWS' },
        { asn: 16509, asn_name: 'AMAZON-02', hosting_provider: 'Amazon AWS' },
        { asn: 24940, asn_name: 'Hetzner Online GmbH', hosting_provider: 'Hetzner' },
      ])
      .mockResolvedValueOnce([
        { peer_enode: 'e1', asn: 'AS16509 Amazon.com, Inc.' },
        { peer_enode: 'e2', asn: 'AS16276 OVH SAS' },
      ]);

    const req = createMockRequest('GET', '/api/v1/network/concentration', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.fleet.provider.top.key).toBe('Amazon AWS');
    expect(data.data.fleet.provider.top.count).toBe(2);
    expect(data.data.fleet.asn.top.key).toBe('AS16509');
    expect(data.data.peers.asn.total).toBe(2);
    expect(data.data.contraScore.score).toBeGreaterThan(0);
  });

  it('degrades to available:false when the ASN columns are missing', async () => {
    mockQuery.mockRejectedValueOnce({ code: '42703', message: 'column "asn" does not exist' });

    const req = createMockRequest('GET', '/api/v1/network/concentration', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.available).toBe(false);
  });

  it('degrades to available:false when peer_snapshots is missing', async () => {
    mockQuery.mockRejectedValueOnce({ code: '42P01', message: 'relation does not exist' });

    const req = createMockRequest('GET', '/api/v1/network/concentration', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.available).toBe(false);
  });

  it('returns 500 when the input queries fail unexpectedly', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection refused'));

    const req = createMockRequest('GET', '/api/v1/network/concentration', {
      headers: { 'x-dashboard-read': '1' },
    });
    const res = await GET(req);
    const data = await res.json();

    expect(res.status).toBe(500);
    expect(data.success).toBe(false);
  });
});
