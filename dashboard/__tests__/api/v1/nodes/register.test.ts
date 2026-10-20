import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v1/nodes/register/route';
import { createMockRequest, createAuthenticatedRequest, mockWithTransaction, mockPgPool } from '@/lib/test-utils';
import { hashApiKey } from '@/lib/api-keys';

// Registration is a PUBLIC endpoint (no auth) per the route header comment.
// All request bodies must include the pre-flight fields added by issue #58:
// `client` (or `clientType`) and `network` (or `chainId`).
function validBody(overrides: Record<string, unknown> = {}) {
  return {
    name: 'test-node-1',
    host: 'https://node1.example.com',
    role: 'masternode',
    rpcUrl: 'https://node1.example.com/rpc',
    client: 'geth',
    network: 'mainnet',
    ...overrides,
  };
}

describe('POST /api/v1/nodes/register', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should register a new node with valid data', async () => {
    const nodeId = '550e8400-e29b-41d4-a716-446655440000';

    mockWithTransaction.mockImplementation(async (fn: any) => {
      const mockClient = {
        query: vi.fn()
          // SELECT existing → none
          .mockResolvedValueOnce({ rows: [] })
          // #1173: registration_attempts INSERT (IP unresolvable in tests → no count queries)
          .mockResolvedValueOnce({ rows: [] })
          // INSERT node → returns id
          .mockResolvedValueOnce({ rows: [{ id: nodeId, name: 'test-node-1', host: 'https://node1.example.com', role: 'masternode', created_at: new Date() }] })
          // INSERT api_key
          .mockResolvedValueOnce({ rows: [] }),
      };
      return fn(mockClient);
    });

    const req = createMockRequest('POST', '/api/v1/nodes/register', {
      body: validBody(),
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(201);
    expect(data.success).toBe(true);
    expect(data.data.nodeId).toBe(nodeId);
    expect(data.data.apiKey).toBeDefined();
  });

  it('returns 429 REGISTRATION_QUOTA when the per-email quota is exhausted (#1173)', async () => {
    mockWithTransaction.mockImplementation(async (fn: any) =>
      fn({
        query: vi.fn()
          .mockResolvedValueOnce({ rows: [] }) // no existing node
          .mockResolvedValueOnce({ rows: [{ n: '10' }] }), // email count at default cap
      }),
    );
    const res = await POST(
      createMockRequest('POST', '/api/v1/nodes/register', { body: validBody({ email: 'a@b.co' }) }),
      {} as never,
    );
    expect(res.status).toBe(429);
    expect((await res.json()).code).toBe('REGISTRATION_QUOTA');
  });

  it('inserts pending / inactive when REGISTRATION_REQUIRE_APPROVAL=true (#1173)', async () => {
    vi.stubEnv('REGISTRATION_REQUIRE_APPROVAL', 'true');
    const insertCalls: unknown[][] = [];
    mockWithTransaction.mockImplementation(async (fn: any) =>
      fn({
        query: vi.fn(async (sql: string, params: unknown[]) => {
          if (sql.includes('count(*)')) return { rows: [{ n: '0' }] };
          if (sql.includes('INSERT INTO skynet.nodes')) {
            insertCalls.push(params);
            return { rows: [{ id: 'n1', name: 'test-node-1', host: 'h', role: 'masternode', created_at: new Date() }] };
          }
          return { rows: [] };
        }),
      }),
    );
    const res = await POST(createMockRequest('POST', '/api/v1/nodes/register', { body: validBody() }), {} as never);
    vi.unstubAllEnvs();
    expect(res.status).toBe(201);
    expect((await res.json()).data.status).toBe('pending');
    expect(insertCalls[0]!.slice(-2)).toEqual(['pending', false]);
  });

  it('should return 400 when pre-flight fields are missing', async () => {
    const req = createMockRequest('POST', '/api/v1/nodes/register', {
      body: {
        name: 'test-node',
        host: 'https://node.example.com',
        role: 'masternode',
        // missing `client` and `network` — pre-flight (#58) should reject
      },
    });

    const res = await POST(req, {} as never);
    const data = await res.json();
    expect(res.status).toBe(400);
    expect(data.error).toMatch(/pre-flight/i);
  });

  it('should return 400 with invalid schema data', async () => {
    const req = createMockRequest('POST', '/api/v1/nodes/register', {
      body: validBody({
        name: '', // invalid — fails min(3)
        role: 'invalid-role',
      }),
    });

    const res = await POST(req, {} as never);
    expect(res.status).toBe(400);
  });

  it('returns 409 on duplicate-name pg unique-constraint violation — #177', async () => {
    mockWithTransaction.mockRejectedValue({ code: '23505' });

    const req = createMockRequest('POST', '/api/v1/nodes/register', {
      body: validBody({ name: 'existing-node' }),
    });

    const res = await POST(req, {} as never);
    const data = await res.json();
    expect(res.status).toBe(409);
    expect(data.code).toBe('DUPLICATE_NAME');
  });

  it('still returns 500 on unrelated DB errors', async () => {
    mockWithTransaction.mockRejectedValue(new Error('connection lost'));

    const req = createMockRequest('POST', '/api/v1/nodes/register', {
      body: validBody({ name: 'unrelated-error' }),
    });

    const res = await POST(req, {} as never);
    expect(res.status).toBe(500);
  });

  // ── #279 ownership-proof tests ────────────────────────────────────────────

  it('#279: re-registration WITHOUT auth returns 409 NAME_TAKEN', async () => {
    const existingId = 'aaa-111';
    // No Authorization header → authenticateRequest returns { valid: false }
    // The transaction callback should throw NAME_TAKEN before touching the DB further
    mockWithTransaction.mockImplementation(async (fn: any) => {
      const mockClient = {
        query: vi.fn()
          // SELECT existing node → found
          .mockResolvedValueOnce({ rows: [{ id: existingId }] }),
      };
      return fn(mockClient);
    });

    const req = createMockRequest('POST', '/api/v1/nodes/register', {
      body: validBody({ name: 'foo' }),
      // No Authorization header — authenticateRequest short-circuits with valid:false
    });

    const res = await POST(req, {} as never);
    const data = await res.json();
    expect(res.status).toBe(409);
    expect(data.code).toBe('NAME_TAKEN');
    expect(data.error).toMatch(/supply existing key/i);
  });

  it('#279: re-registration WITH wrong key returns 403 FORBIDDEN', async () => {
    const existingId = 'aaa-111';
    const wrongNodeId = 'bbb-222'; // different node

    // Set up pool mock BEFORE transaction so authenticateRequest (called inside fn) sees it
    mockPgPool.query
      .mockResolvedValueOnce({ rows: [{ node_id: wrongNodeId, permissions: ['heartbeat'] }] }) // api_keys lookup
      .mockResolvedValueOnce({ rows: [] }); // last_used_at update

    mockWithTransaction.mockImplementation(async (fn: any) => {
      const mockClient = {
        query: vi.fn()
          .mockResolvedValueOnce({ rows: [{ id: existingId }] }),
      };
      return fn(mockClient);
    });

    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/register', {
      body: validBody({ name: 'foo' }),
      apiKey: 'xdc_wrongkey',
    });

    const res = await POST(req, {} as never);
    const data = await res.json();
    expect(res.status).toBe(403);
    expect(data.code).toBe('FORBIDDEN');
  });

  it('#279: re-registration WITH correct key returns 200 and new apiKey', async () => {
    const existingId = 'aaa-111';

    // Set up pool mock BEFORE transaction so authenticateRequest (called inside fn) sees it
    mockPgPool.query
      .mockResolvedValueOnce({ rows: [{ node_id: existingId, permissions: ['heartbeat', 'metrics'] }] })
      .mockResolvedValueOnce({ rows: [] }); // last_used_at update

    mockWithTransaction.mockImplementation(async (fn: any) => {
      const mockClient = {
        query: vi.fn()
          // SELECT existing node → found
          .mockResolvedValueOnce({ rows: [{ id: existingId }] })
          // UPDATE node
          .mockResolvedValueOnce({ rows: [{ id: existingId, name: 'foo', host: 'node.example.com', role: 'fullnode', created_at: new Date() }] })
          // DELETE old keys
          .mockResolvedValueOnce({ rows: [] })
          // INSERT new key
          .mockResolvedValueOnce({ rows: [] }),
      };
      return fn(mockClient);
    });

    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/register', {
      body: validBody({ name: 'foo' }),
      apiKey: 'xdc_correctkey',
    });

    const res = await POST(req, {} as never);
    const data = await res.json();
    expect(res.status).toBe(200);
    expect(data.success).toBe(true);
    expect(data.data.nodeId).toBe(existingId);
    expect(data.data.apiKey).toBeDefined();
  });

  it('accepts arbitrary network names and derives chain_id from numeric network (#544)', async () => {
    const nodeId = '660e8400-e29b-41d4-a716-446655440000';
    let capturedChainId: unknown = null;

    mockWithTransaction.mockImplementation(async (fn: any) => {
      const mockClient = {
        query: vi.fn().mockImplementation((sql: string, params: unknown[]) => {
          if (sql.includes('SELECT id FROM skynet.nodes')) {
            capturedChainId = params[1];
            return { rows: [] };
          }
          if (sql.includes('INSERT INTO skynet.nodes')) {
            return { rows: [{ id: nodeId, name: 'random-node', host: 'https://rnd.example.com', role: 'fullnode', created_at: new Date() }] };
          }
          return { rows: [] };
        }),
      };
      return fn(mockClient);
    });

    const req = createMockRequest('POST', '/api/v1/nodes/register', {
      body: validBody({ name: 'random-node', network: '20250', role: 'fullnode' }),
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(201);
    expect(data.success).toBe(true);
    expect(capturedChainId).toBe(20250);
  });

  // #975: the mint path must store the API key hash-only. A regression here
  // (writing the plaintext key again) would silently reintroduce plaintext
  // storage even though every verification path now checks key_hash.
  it('#975: mints the api_keys row hash-only — key_hash = hashApiKey(apiKey), key column untouched', async () => {
    const nodeId = '770e8400-e29b-41d4-a716-446655440000';
    let insertParams: unknown[] | undefined;

    mockWithTransaction.mockImplementation(async (fn: any) => {
      const mockClient = {
        query: vi.fn().mockImplementation((sql: string, params: unknown[]) => {
          if (sql.includes('SELECT id FROM skynet.nodes')) return { rows: [] };
          if (sql.includes('INSERT INTO skynet.nodes')) {
            return { rows: [{ id: nodeId, name: 'hash-test-node', host: 'https://hash.example.com', role: 'fullnode', created_at: new Date() }] };
          }
          if (sql.includes('INSERT INTO skynet.api_keys')) {
            insertParams = params;
            return { rows: [] };
          }
          return { rows: [] };
        }),
      };
      return fn(mockClient);
    });

    const req = createMockRequest('POST', '/api/v1/nodes/register', {
      body: validBody({ name: 'hash-test-node' }),
    });

    const res = await POST(req, {} as never);
    const data = await res.json();

    expect(res.status).toBe(201);
    const returnedApiKey = data.data.apiKey as string;
    expect(returnedApiKey).toMatch(/^xdc_[0-9a-f]{64}$/);

    // The INSERT must carry the hash of the returned key, never the
    // plaintext key itself.
    expect(insertParams).toBeDefined();
    expect(insertParams).toContain(hashApiKey(returnedApiKey));
    expect(insertParams).not.toContain(returnedApiKey);
  });
});
