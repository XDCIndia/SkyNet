import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v1/nodes/register/route';
import { createMockRequest, mockWithTransaction } from '@/lib/test-utils';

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
});
