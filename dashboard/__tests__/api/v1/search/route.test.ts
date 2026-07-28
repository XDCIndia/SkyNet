/**
 * Integration tests for GET /api/v1/search — global entity search (#374, ADR-007).
 *
 * Nodes and validators are DB-backed and go through the mocked query() from
 * lib/test-utils. Addresses come from the real curated entity-label registry
 * (lib/entity-labels.ts reads config/entity-labels.json directly — see
 * __tests__/lib/entity-labels.test.ts for the precedent of testing against
 * the real file rather than mocking it).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { GET } from '@/app/api/v1/search/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';

const nodeRow = {
  id: 'node-1',
  name: 'xdc-fullnode-1',
  role: 'fullnode',
  status: 'healthy',
  network: 'mainnet',
  chain_id: 50,
  client_type: 'geth',
  block_height: 12345,
  is_active: true,
  last_heartbeat: '2026-07-28T00:00:00Z',
  node_ip: '203.0.113.7',
  host: 'node1.internal.example.com',
};

const validatorRow = {
  address: '0xabc0000000000000000000000000000000dead',
  status: 'active',
  owner: '0xowner0000000000000000000000000000000000',
  stake_xdc: '10000000.00',
  voter_count: 5,
  ethstats_name: 'xdc-validator-1',
  epoch: 100,
  collected_at: '2026-07-28T00:00:00Z',
};

function mockSearch(nodeRows: object[] = [], validatorRows: object[] = []) {
  mockQuery
    .mockResolvedValueOnce({ rows: nodeRows }) // searchNodes
    .mockResolvedValueOnce({ rows: validatorRows }); // searchValidators
}

describe('GET /api/v1/search', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockQuery.mockResolvedValue({ rows: [] });
  });

  // ------- empty query ---------------------------------------------------

  it('returns empty groups for a missing q param without touching the DB', async () => {
    const req = createMockRequest('GET', '/api/v1/search');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.nodes).toEqual([]);
    expect(body.validators).toEqual([]);
    expect(body.addresses).toEqual([]);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns empty groups for a whitespace-only q param without touching the DB', async () => {
    const req = createMockRequest('GET', '/api/v1/search?q=%20%20%20');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.nodes).toEqual([]);
    expect(body.validators).toEqual([]);
    expect(body.addresses).toEqual([]);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  // ------- no matches ------------------------------------------------------

  it('returns empty arrays (not an error) when nothing matches', async () => {
    mockSearch([], []);
    const req = createMockRequest('GET', '/api/v1/search?q=zzz-nonexistent-zzz-999');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.nodes).toEqual([]);
    expect(body.validators).toEqual([]);
    expect(body.addresses).toEqual([]);
  });

  // ------- multi-entity match ------------------------------------------------

  it('returns results across nodes, validators and addresses for a term that matches all three', async () => {
    mockSearch([nodeRow], [validatorRow]);
    // "xdc" matches the mocked node/validator rows above AND the curated
    // registry's many "XDC Masternode ..." labels (real registry, no mock).
    const req = createMockRequest('GET', '/api/v1/search?q=xdc');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.nodes.length).toBeGreaterThan(0);
    expect(body.validators.length).toBeGreaterThan(0);
    expect(body.addresses.length).toBeGreaterThan(0);
    expect(body.nodes[0].name).toBe('xdc-fullnode-1');
    expect(body.validators[0].ethstatsName).toBe('xdc-validator-1');
  });

  // ------- limit clamping ---------------------------------------------------

  it('clamps a non-numeric limit to the default (the ?limit=abc 500 defect)', async () => {
    mockSearch([], []);
    const req = createMockRequest('GET', '/api/v1/search?q=node&limit=abc');
    const res = await GET(req);
    expect(res.status).toBe(200);
    const [, nodeParams] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(nodeParams[1]).toBe(5); // DEFAULT_SEARCH_LIMIT
  });

  it('clamps a negative limit to the default', async () => {
    mockSearch([], []);
    const req = createMockRequest('GET', '/api/v1/search?q=node&limit=-10');
    await GET(req);
    const [, nodeParams] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(nodeParams[1]).toBe(5);
  });

  it('clamps a limit above the maximum down to 20', async () => {
    mockSearch([], []);
    const req = createMockRequest('GET', '/api/v1/search?q=node&limit=9999');
    await GET(req);
    const [, nodeParams] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(nodeParams[1]).toBe(20); // MAX_SEARCH_LIMIT
  });

  it('accepts a valid in-range limit', async () => {
    mockSearch([], []);
    const req = createMockRequest('GET', '/api/v1/search?q=node&limit=2');
    await GET(req);
    const [, nodeParams] = mockQuery.mock.calls[0] as [string, unknown[]];
    expect(nodeParams[1]).toBe(2);
  });

  // ------- SQL-injection-shaped input ----------------------------------------

  it('treats a SQL-injection-shaped query as an ordinary (non-matching) search term', async () => {
    mockSearch([], []);
    const injection = "'; DROP TABLE skynet.nodes; --";
    const req = createMockRequest('GET', `/api/v1/search?q=${encodeURIComponent(injection)}`);
    const res = await GET(req);
    expect(res.status).toBe(200);

    const [nodeSql, nodeParams] = mockQuery.mock.calls[0] as [string, unknown[]];
    const [validatorSql, validatorParams] = mockQuery.mock.calls[1] as [string, unknown[]];

    // The raw payload must never be concatenated into the SQL text.
    expect(nodeSql).not.toContain('DROP TABLE');
    expect(validatorSql).not.toContain('DROP TABLE');
    expect(nodeSql).toContain('$1');
    expect(validatorSql).toContain('$1');

    // It travels only as a bound parameter value.
    expect(String(nodeParams[0])).toContain('drop table');
    expect(String(validatorParams[0])).toContain('drop table');
  });

  // ------- anonymous vs authenticated ----------------------------------------

  it('strips nodeIp/host from node results for anonymous callers', async () => {
    mockSearch([nodeRow], []);
    const req = createMockRequest('GET', '/api/v1/search?q=xdc-fullnode');
    const res = await GET(req);
    const body = await res.json();
    expect(body.nodes).toHaveLength(1);
    expect(body.nodes[0]).not.toHaveProperty('nodeIp');
    expect(body.nodes[0]).not.toHaveProperty('host');
    expect(body.nodes[0].name).toBe('xdc-fullnode-1');
  });

  it('includes nodeIp/host in node results for authenticated callers', async () => {
    mockSearch([nodeRow], []);
    const req = createAuthenticatedRequest('GET', '/api/v1/search?q=xdc-fullnode');
    const res = await GET(req);
    const body = await res.json();
    expect(body.nodes).toHaveLength(1);
    expect(body.nodes[0].nodeIp).toBe('203.0.113.7');
    expect(body.nodes[0].host).toBe('node1.internal.example.com');
  });

  it('never gates validators or addresses behind auth (already public elsewhere)', async () => {
    mockSearch([], [validatorRow]);
    const anonReq = createMockRequest('GET', '/api/v1/search?q=xdc-validator');
    const anonRes = await GET(anonReq);
    const anonBody = await anonRes.json();
    expect(anonBody.validators).toHaveLength(1);
    expect(anonBody.validators[0].address).toBe(validatorRow.address);
  });

  // ------- error handling ---------------------------------------------------

  it('returns 500 when the db query throws', async () => {
    mockQuery.mockReset();
    mockQuery.mockRejectedValue(new Error('DB connection lost'));
    const req = createMockRequest('GET', '/api/v1/search?q=node');
    const res = await GET(req);
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.success).toBe(false);
  });
});
