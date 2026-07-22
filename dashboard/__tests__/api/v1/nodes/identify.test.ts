import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v1/nodes/identify/route';
import { createMockRequest, mockWithTransaction } from '@/lib/test-utils';

// Issue #443 — the identify endpoint previously returned a node's stored
// API key to ANY caller who could supply its fingerprint (public on-chain
// data: coinbase@ip) or just its name. These tests pin the fixed behavior:
// recovery requires a source-IP match, rotates the key instead of
// returning the stored one, and name-only lookup no longer exists.

const FINGERPRINT = '0x1111111111111111111111111111111111111111@203.0.113.10:geth:mainnet';
const EXISTING_NODE = { id: 'node-uuid-1', name: 'geth-v2.6.8-fullnode-203.0.113.10-mainnet', fingerprint: FINGERPRINT };

function identifyBody(overrides: Record<string, unknown> = {}) {
  return {
    fingerprint: FINGERPRINT,
    clientType: 'geth',
    network: 'mainnet',
    ...overrides,
  };
}

describe('POST /api/v1/nodes/identify (#443)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('rejects key recovery when the source IP does not match the fingerprint IP', async () => {
    const queries: { text: string; params: unknown[] }[] = [];
    mockWithTransaction.mockImplementation(async (fn: any) => {
      const mockClient = {
        query: vi.fn().mockImplementation((text: string, params: unknown[]) => {
          queries.push({ text, params });
          if (text.includes('FROM skynet.nodes WHERE fingerprint')) {
            return { rows: [EXISTING_NODE] };
          }
          return { rows: [] };
        }),
      };
      return fn(mockClient);
    });

    const req = createMockRequest('POST', '/api/v1/nodes/identify', {
      body: identifyBody(),
      headers: { 'x-forwarded-for': '198.51.100.99' }, // attacker IP ≠ fingerprint IP
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(403);
    expect(data.code).toBe('IP_MISMATCH');
    expect(JSON.stringify(data)).not.toContain('xdc_');
    // No key may be issued or rotated on a rejected recovery
    expect(queries.some(q => q.text.includes('INSERT INTO skynet.api_keys'))).toBe(false);
    expect(queries.some(q => q.text.includes('SET is_active = false'))).toBe(false);
  });

  it('rotates the key (never returns a stored key) on verified recovery', async () => {
    const queries: { text: string; params: unknown[] }[] = [];
    mockWithTransaction.mockImplementation(async (fn: any) => {
      const mockClient = {
        query: vi.fn().mockImplementation((text: string, params: unknown[]) => {
          queries.push({ text, params });
          if (text.includes('FROM skynet.nodes WHERE fingerprint')) {
            return { rows: [EXISTING_NODE] };
          }
          return { rows: [] };
        }),
      };
      return fn(mockClient);
    });

    const req = createMockRequest('POST', '/api/v1/nodes/identify', {
      body: identifyBody(),
      headers: { 'x-forwarded-for': '203.0.113.10' }, // matches fingerprint IP
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.isNew).toBe(false);
    expect(data.data.apiKey).toMatch(/^xdc_[0-9a-f]{64}$/);

    // Old keys deactivated, exactly one new key inserted — hashed, never plaintext
    expect(queries.some(q => q.text.includes('SET is_active = false') && q.params[0] === EXISTING_NODE.id)).toBe(true);
    const insert = queries.find(q => q.text.includes('INSERT INTO skynet.api_keys'));
    expect(insert).toBeDefined();
    expect(insert!.params[0]).toMatch(/^[0-9a-f]{64}$/); // key_hash, not plaintext
    expect(insert!.params[0]).not.toBe(data.data.apiKey);
  });

  it('does not match nodes by name alone (name guessing yields a NEW node, not the victim key)', async () => {
    const queries: { text: string; params: unknown[] }[] = [];
    mockWithTransaction.mockImplementation(async (fn: any) => {
      const mockClient = {
        query: vi.fn().mockImplementation((text: string, params: unknown[]) => {
          queries.push({ text, params });
          if (text.includes('WHERE fingerprint')) return { rows: [] }; // no fingerprint match
          if (text === 'SELECT id FROM skynet.nodes WHERE name = $1') return { rows: [] }; // name free
          if (text.includes('INSERT INTO skynet.nodes')) {
            return { rows: [{ id: 'new-node-uuid', name: params[0], created_at: new Date() }] };
          }
          return { rows: [] };
        }),
      };
      return fn(mockClient);
    });

    const req = createMockRequest('POST', '/api/v1/nodes/identify', {
      body: identifyBody({
        fingerprint: '0x2222222222222222222222222222222222222222@203.0.113.77:geth:mainnet',
        name: EXISTING_NODE.name, // attacker supplies a known node name
      }),
      headers: { 'x-forwarded-for': '198.51.100.99' },
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(201);
    expect(data.data.isNew).toBe(true);
    expect(data.data.nodeId).toBe('new-node-uuid');
    // No recovery path taken: no deactivation of the victim's keys
    expect(queries.some(q => q.text.includes('SET is_active = false'))).toBe(false);
  });

  it('stores new keys hashed-only (key column NULL)', async () => {
    const queries: { text: string; params: unknown[] }[] = [];
    mockWithTransaction.mockImplementation(async (fn: any) => {
      const mockClient = {
        query: vi.fn().mockImplementation((text: string, params: unknown[]) => {
          queries.push({ text, params });
          if (text.includes('INSERT INTO skynet.nodes')) {
            return { rows: [{ id: 'new-node-uuid', name: params[0], created_at: new Date() }] };
          }
          return { rows: [] };
        }),
      };
      return fn(mockClient);
    });

    const req = createMockRequest('POST', '/api/v1/nodes/identify', {
      body: identifyBody(),
      headers: { 'x-forwarded-for': '203.0.113.10' },
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(201);
    const insert = queries.find(q => q.text.includes('INSERT INTO skynet.api_keys'));
    expect(insert).toBeDefined();
    expect(insert!.text).toContain('VALUES (NULL, $1');
    expect(insert!.params[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(data.data.apiKey).toMatch(/^xdc_/);
    // server→agent credential is decoupled from the agent key
    const agentKeyUpdate = queries.find(q => q.text.includes('SET agent_key'));
    expect(agentKeyUpdate).toBeDefined();
    expect(agentKeyUpdate!.params[0]).not.toBe(data.data.apiKey);
  });
});
