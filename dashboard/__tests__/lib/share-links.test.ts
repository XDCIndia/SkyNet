import { describe, it, expect, vi } from 'vitest';
import {
  SHARE_TOKEN_REGEX,
  generateShareToken,
  isValidShareTokenFormat,
  evaluateShareLink,
  fetchShareLinkByToken,
  fetchShareStatsPayload,
  type ShareLinkRow,
} from '@/lib/share-links';

const NOW = new Date('2026-07-26T04:00:00Z');

function makeRow(overrides: Partial<ShareLinkRow> = {}): ShareLinkRow {
  return {
    id: 'b7f2c0a4-1d2e-4f5a-9b8c-7d6e5f4a3b2c',
    token: generateShareToken(),
    label: 'Mainnet fleet health',
    created_by: 'api-key',
    created_at: new Date('2026-07-01T00:00:00Z'),
    expires_at: null,
    revoked_at: null,
    ...overrides,
  };
}

describe('share token generation & format gate', () => {
  it('generates 32-char base64url tokens matching the format regex', () => {
    for (let i = 0; i < 50; i++) {
      const token = generateShareToken();
      expect(token).toMatch(SHARE_TOKEN_REGEX);
      expect(isValidShareTokenFormat(token)).toBe(true);
    }
  });

  it('generates unique tokens', () => {
    const tokens = new Set(Array.from({ length: 200 }, () => generateShareToken()));
    expect(tokens.size).toBe(200);
  });

  it('rejects malformed tokens', () => {
    expect(isValidShareTokenFormat('')).toBe(false);
    expect(isValidShareTokenFormat('short')).toBe(false);
    expect(isValidShareTokenFormat('a'.repeat(31))).toBe(false);
    expect(isValidShareTokenFormat('a'.repeat(33))).toBe(false);
    // URL-unsafe / injection-adjacent characters.
    expect(isValidShareTokenFormat('a'.repeat(31) + '+')).toBe(false);
    expect(isValidShareTokenFormat('a'.repeat(31) + "'")).toBe(false);
    expect(isValidShareTokenFormat('a'.repeat(31) + ' ')).toBe(false);
  });
});

describe('evaluateShareLink', () => {
  it('returns not_found for a missing row', () => {
    expect(evaluateShareLink(null, NOW)).toBe('not_found');
  });

  it('returns active for a link with no expiry and no revocation', () => {
    expect(evaluateShareLink(makeRow(), NOW)).toBe('active');
  });

  it('returns active when expiry is in the future', () => {
    const row = makeRow({ expires_at: new Date('2026-08-01T00:00:00Z') });
    expect(evaluateShareLink(row, NOW)).toBe('active');
  });

  it('returns expired at and after expires_at', () => {
    const at = makeRow({ expires_at: NOW });
    expect(evaluateShareLink(at, NOW)).toBe('expired');
    const past = makeRow({ expires_at: new Date('2026-07-01T00:00:00Z') });
    expect(evaluateShareLink(past, NOW)).toBe('expired');
  });

  it('returns revoked when revoked_at is set, even if the link also expired', () => {
    const row = makeRow({
      revoked_at: new Date('2026-07-20T00:00:00Z'),
      expires_at: new Date('2026-07-01T00:00:00Z'),
    });
    // Revocation wins — an admin kill-switch must beat expiry semantics.
    expect(evaluateShareLink(row, NOW)).toBe('revoked');
  });

  it('accepts ISO strings as well as Date objects', () => {
    const row = makeRow({ expires_at: '2026-07-20T00:00:00.000Z' });
    expect(evaluateShareLink(row, NOW)).toBe('expired');
  });
});

describe('fetchShareLinkByToken', () => {
  it('returns null for malformed tokens WITHOUT touching the database', async () => {
    const queryFn = vi.fn();
    const row = await fetchShareLinkByToken(queryFn, "'; DROP TABLE share_links; --");
    expect(row).toBeNull();
    expect(queryFn).not.toHaveBeenCalled();
  });

  it('returns null for an unknown token', async () => {
    const queryFn = vi.fn().mockResolvedValue({ rows: [] });
    const row = await fetchShareLinkByToken(queryFn, generateShareToken());
    expect(row).toBeNull();
    expect(queryFn).toHaveBeenCalledTimes(1);
  });

  it('returns the row for a known token, queried parameterised', async () => {
    const expected = makeRow();
    const queryFn = vi.fn().mockResolvedValue({ rows: [expected] });
    const row = await fetchShareLinkByToken(queryFn, expected.token);
    expect(row).toEqual(expected);
    const [text, params] = queryFn.mock.calls[0];
    expect(text).toContain('$1');
    expect(text).not.toContain(expected.token);
    expect(params).toEqual([expected.token]);
  });
});

// Hostile rows: operator-controlled name/client strings embedding raw IPv4,
// and a populated ip column — the share payload must strip all of it.
const HOSTILE_NODE_ROW = {
  name: 'geth-mainnet-203.0.113.10',
  chain_id: 50,
  network: 'mainnet',
  node_ip: '203.0.113.10',
  coinbase: '0xabc123',
  client_type: 'geth',
  client_version: 'Geth/v1.13.14 45.67.89.10',
  block_height: 80000000,
  block_hash: '0xdeadbeef',
  peer_count: 25,
  pending_tx: 3,
  gas_price: 12500000000,
  rpc_latency_ms: 42,
  is_syncing: false,
  is_active: true,
  mining: true,
  uptime_percent: 99.5,
  last_committed_number: 100,
  last_committed_round: 1,
  last_committed_hash: '0xbeef',
  propagation_ms: 120.5,
  location_lat: 50.1,
  location_lng: 8.6,
  location_country: 'DE',
  last_seen: new Date('2026-07-26T03:59:00Z'),
};

const NETWORK_ROW = {
  chain_id: 50,
  node_count: 1,
  active_count: 1,
  syncing_count: 0,
  best_block: 80000000,
  avg_block_time_ms: 2000,
  avg_propagation_ms: 130,
  blocks_fresh: true,
};

describe('fetchShareStatsPayload masking (public surface)', () => {
  it('strips the ip field entirely and masks IPs embedded in operator strings', async () => {
    const queryFn = vi.fn().mockImplementation((text: string) => {
      if (text.includes('v_stats_nodes')) return Promise.resolve({ rows: [HOSTILE_NODE_ROW] });
      return Promise.resolve({ rows: [NETWORK_ROW] });
    });

    const payload = await fetchShareStatsPayload(queryFn);
    const node = payload.nodes[0]!;

    // No IP column at all on the share surface — not even masked octets.
    expect(node.ip).toBeNull();
    // Embedded IPs in names/client versions are display-masked (#599 pattern).
    expect(node.name).toBe('geth-mainnet-203.0.113.x');
    expect(node.clientVersion).toBe('Geth/v1.13.14 45.67.89.x');
    // The whole frame must contain no raw IPv4 literal anywhere.
    expect(JSON.stringify(payload)).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
  });

  it('keeps the network summary intact', async () => {
    const queryFn = vi.fn().mockImplementation((text: string) => {
      if (text.includes('v_stats_nodes')) return Promise.resolve({ rows: [HOSTILE_NODE_ROW] });
      return Promise.resolve({ rows: [NETWORK_ROW] });
    });

    const payload = await fetchShareStatsPayload(queryFn);
    expect(payload.network[0]).toMatchObject({
      chainId: 50,
      nodeCount: 1,
      active: 1,
      bestBlock: 80000000,
      blocksFresh: true,
    });
  });

  it('degrades to empty payload when the views are missing (pre-migration)', async () => {
    const onError = vi.fn();
    const queryFn = vi.fn().mockRejectedValue(new Error('relation skynet.v_stats_nodes does not exist'));
    const payload = await fetchShareStatsPayload(queryFn, onError);
    expect(payload).toEqual({ network: [], nodes: [] });
    expect(onError).toHaveBeenCalled();
  });
});
