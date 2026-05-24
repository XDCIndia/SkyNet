import { describe, it, expect, beforeEach, vi } from 'vitest';
import { POST } from '@/app/api/v1/nodes/register/route';
import { createAuthenticatedRequest, mockWithTransaction } from '@/lib/test-utils';

// Public registration endpoint — no auth required. Re-registering an existing
// name updates the row instead of returning 409.

describe('POST /api/v1/nodes/register', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const validBody = {
    name: 'test-node-1',
    host: 'https://node1.example.com',
    role: 'masternode',
    rpcUrl: 'https://node1.example.com/rpc',
    client: 'geth',
    network: 'mainnet',
  };

  it('registers a new node with valid data', async () => {
    const nodeId = '550e8400-e29b-41d4-a716-446655440000';

    mockWithTransaction.mockImplementation(async (fn) => {
      const mockClient = {
        query: vi.fn()
          .mockResolvedValueOnce({ rows: [] })
          .mockResolvedValueOnce({ rows: [{ id: nodeId, name: validBody.name, host: validBody.host, role: validBody.role, created_at: new Date() }] })
          .mockResolvedValueOnce({ rows: [] }),
      };
      return fn(mockClient);
    });

    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/register', { body: validBody });
    const res = await POST(req, {} as any);
    const data = await res.json();

    expect(res.status).toBe(201);
    expect(data.success).toBe(true);
    expect(data.data.nodeId).toBe(nodeId);
    expect(data.data.apiKey).toBeDefined();
  });

  it('returns 400 when pre-flight fields are missing', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/register', {
      body: { host: 'https://node.example.com' },
    });
    const res = await POST(req, {} as any);
    const data = await res.json();
    expect(res.status).toBe(400);
    expect(data.error).toMatch(/Pre-flight/);
  });

  it('returns 400 when zod schema validation fails', async () => {
    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/register', {
      body: { name: '', host: 'not-a-url', role: 'invalid-role', client: 'geth', network: 'mainnet' },
    });
    const res = await POST(req, {} as any);
    expect(res.status).toBe(400);
  });

  it('re-registers an existing node (updates row) instead of returning 409', async () => {
    const nodeId = '550e8400-e29b-41d4-a716-446655440000';

    mockWithTransaction.mockImplementation(async (fn) => {
      const mockClient = {
        query: vi.fn()
          .mockResolvedValueOnce({ rows: [{ id: nodeId }] })
          .mockResolvedValueOnce({ rows: [{ id: nodeId, name: 'existing-node', host: validBody.host, role: validBody.role, created_at: new Date() }] })
          .mockResolvedValueOnce({ rows: [] })
          .mockResolvedValueOnce({ rows: [] }),
      };
      return fn(mockClient);
    });

    const req = createAuthenticatedRequest('POST', '/api/v1/nodes/register', {
      body: { ...validBody, name: 'existing-node' },
    });
    const res = await POST(req, {} as any);
    const data = await res.json();

    expect(res.status).toBe(201);
    expect(data.success).toBe(true);
    expect(data.data.nodeId).toBe(nodeId);
  });
});
