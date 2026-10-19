import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET as peersGET } from '@/app/api/v1/peers/route';
import { GET as healthyPeersGET } from '@/app/api/v1/peers/healthy/route';
import {
  createMockRequest,
  createAuthenticatedRequest,
  mockQuery,
} from '@/lib/test-utils';

// Issue #162 / SEC-006: peer endpoints expose infrastructure details. They
// remain callable without auth for the public dashboard, but anonymous callers
// must not receive peer identities (enode/IP/ASN/client version) or the banned
// peer list.

vi.mock('net', () => ({
  default: {
    Socket: vi.fn().mockImplementation(() => ({
      setTimeout: vi.fn(),
      connect: vi.fn(),
      on: vi.fn((event: string, fn: () => void) => {
        if (event === 'connect') fn();
        return { on: vi.fn() };
      }),
      destroy: vi.fn(),
    })),
  },
}));

describe('GET /api/peers optional auth + redaction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockResolvedValue({ rows: [] });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          result: [
            {
              id: 'peer-1',
              enode: 'enode://abc@1.2.3.4:30303',
              name: 'XDC/v1.0',
              network: { remoteAddress: '1.2.3.4:30303', inbound: false },
              protocols: { eth: { version: 67 } },
            },
          ],
        }),
      })
    );
  });

  it('returns redacted peer data for anonymous callers', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [] }) // banned peers
      .mockResolvedValueOnce({ rows: [{ unique_peers_24h: '1', unique_ips_24h: '1', inbound_24h: '0', outbound_24h: '1' }] }) // stats
      .mockResolvedValueOnce({ rows: [{ has_ever_recorded: true }] }); // #883 everRecordedResult

    const res = await peersGET(createMockRequest('GET', 'http://localhost/api/peers'));
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.live.peers).toHaveLength(1);
    const peer = body.live.peers[0];
    expect(peer.enode).toBe('');
    expect(peer.ip).toBe('');
    expect(peer.clientVersion).toBe('');
    expect(peer.asn).toBe('');
    expect(peer.lat).toBe(0);
    expect(peer.lon).toBe(0);
    expect(body.banned).toEqual([]);
  });

  it('returns full peer data for authenticated callers', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: 1, enode: 'enode://banned@5.6.7.8:30303', remote_ip: '5.6.7.8', reason: 'spam', banned_at: new Date().toISOString() }] }) // banned peers
      .mockResolvedValueOnce({ rows: [{ unique_peers_24h: '1', unique_ips_24h: '1', inbound_24h: '0', outbound_24h: '1' }] }) // stats
      .mockResolvedValueOnce({ rows: [{ has_ever_recorded: true }] }); // #883 everRecordedResult

    const res = await peersGET(
      createAuthenticatedRequest('GET', 'http://localhost/api/peers')
    );
    expect(res.status).toBe(200);
    const body = await res.json();

    const peer = body.live.peers[0];
    expect(peer.enode).toBe('enode://abc@1.2.3.4:30303');
    expect(peer.ip).toBe('1.2.3.4');
    expect(peer.clientVersion).toBe('XDC/v1.0');
    expect(body.banned).toHaveLength(1);
  });

  /**
   * #883 — skynet.peer_snapshots is populated exclusively by the Go
   * agent's admin_peers probe, and only ~3 of 851 fleet nodes currently
   * run it (see #890). `history.uniquePeers24h` etc. used to read as
   * genuine 24h measurements even when the table has never been written.
   */
  it('#883: reports history.measured: false with a reason naming agent coverage when peer_snapshots has never been written', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [] }) // banned peers
      .mockResolvedValueOnce({ rows: [{ unique_peers_24h: '0', unique_ips_24h: '0', inbound_24h: '0', outbound_24h: '0' }] }) // stats
      .mockResolvedValueOnce({ rows: [{ has_ever_recorded: false }] }); // everRecordedResult

    const res = await peersGET(createMockRequest('GET', 'http://localhost/api/peers'));
    const body = await res.json();

    expect(body.history.measured).toBe(false);
    expect(body.history.unmeasuredReason).toMatch(/agent-monitored/);
    expect(body.history.unmeasuredReason).toMatch(/peer_snapshots/);
  });

  it('#883: reports history.measured: true (no unmeasuredReason) once peer_snapshots has ever recorded a row', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [] }) // banned peers
      .mockResolvedValueOnce({ rows: [{ unique_peers_24h: '0', unique_ips_24h: '0', inbound_24h: '0', outbound_24h: '0' }] }) // stats
      .mockResolvedValueOnce({ rows: [{ has_ever_recorded: true }] }); // everRecordedResult

    const res = await peersGET(createMockRequest('GET', 'http://localhost/api/peers'));
    const body = await res.json();

    expect(body.history.measured).toBe(true);
    expect(body.history.unmeasuredReason).toBeUndefined();
  });
});

describe('GET /api/v1/peers/healthy optional auth + redaction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockResolvedValue({ rows: [] });
  });

  it('returns only aggregate counts for anonymous callers', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ has_ever_recorded: true }] }) // #883 everRecordedResult
      .mockResolvedValueOnce({
        rows: [
          {
            peer_enode: 'enode://abc@1.2.3.4:30303',
            peer_name: 'XDC/v1.0',
            remote_ip: '1.2.3.4',
            remote_port: 30303,
            client_version: 'XDC/v1.0',
            protocols: ['eth/67'],
            direction: 'outbound',
            country: 'US',
            city: 'New York',
            collected_at: new Date(),
            node_name: 'node-1',
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] }); // registered node enodes

    const res = await healthyPeersGET(
      createMockRequest('GET', 'http://localhost/api/v1/peers/healthy')
    );
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.totalPeers).toBe(1);
    expect(body.peers).toEqual([]);
    expect(body.enodes).toEqual([]);
    expect(body.unhealthyPeers).toEqual([]);
  });

  it('returns full peer lists for authenticated callers', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            peer_enode: 'enode://abc@1.2.3.4:30303',
            peer_name: 'XDC/v1.0',
            remote_ip: '1.2.3.4',
            remote_port: 30303,
            client_version: 'XDC/v1.0',
            protocols: ['eth/67'],
            direction: 'outbound',
            country: 'US',
            city: 'New York',
            collected_at: new Date(),
            node_name: 'node-1',
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] }); // registered node enodes

    const res = await healthyPeersGET(
      createAuthenticatedRequest('GET', 'http://localhost/api/v1/peers/healthy')
    );
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.peers).toHaveLength(1);
    expect(body.peers[0].enode).toBe('enode://abc@1.2.3.4:30303');
    expect(body.enodes).toHaveLength(1);
  });

  it('returns empty static-nodes list for anonymous callers', async () => {
    const res = await healthyPeersGET(
      createMockRequest('GET', 'http://localhost/api/v1/peers/healthy?format=static-nodes')
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual([]);
  });

  it('returns empty text list for anonymous callers', async () => {
    const res = await healthyPeersGET(
      createMockRequest('GET', 'http://localhost/api/v1/peers/healthy?format=text')
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toBe('');
  });
});
