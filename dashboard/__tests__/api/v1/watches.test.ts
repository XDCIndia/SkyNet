import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET, POST, PATCH, DELETE } from '@/app/api/v1/watches/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';

const TRANSFER_TOPIC0 =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const validBody = {
  address: '0x' + 'a'.repeat(40),
  event_signature: 'Transfer(address,address,uint256)',
  label: 'USDT transfers',
  chain_id: 50,
  severity: 'warning',
};

function watchRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 7,
    address: '0x' + 'a'.repeat(40),
    topic0: TRANSFER_TOPIC0,
    event_signature: 'Transfer(address,address,uint256)',
    label: 'USDT transfers',
    chain_id: 50,
    severity: 'warning',
    is_active: true,
    last_checked_block: null,
    last_match_at: null,
    last_error: null,
    consecutive_failures: 0,
    created_at: '2026-07-26T00:00:00Z',
    updated_at: '2026-07-26T00:00:00Z',
    ...overrides,
  };
}

describe('/api/v1/watches', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('authentication', () => {
    it('GET rejects unauthenticated requests with 401', async () => {
      const res = await GET(createMockRequest('GET', '/api/v1/watches'));
      expect(res.status).toBe(401);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('POST rejects unauthenticated requests with 401', async () => {
      const res = await POST(createMockRequest('POST', '/api/v1/watches', { body: validBody }));
      expect(res.status).toBe(401);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('PATCH rejects unauthenticated requests with 401', async () => {
      const res = await PATCH(createMockRequest('PATCH', '/api/v1/watches?id=7', { body: { is_active: false } }));
      expect(res.status).toBe(401);
    });

    it('DELETE rejects unauthenticated requests with 401', async () => {
      const res = await DELETE(createMockRequest('DELETE', '/api/v1/watches?id=7'));
      expect(res.status).toBe(401);
    });
  });

  describe('GET', () => {
    it('lists watches', async () => {
      mockQuery.mockResolvedValue([watchRow()]); // queryAll resolves to the rows array
      const res = await GET(createAuthenticatedRequest('GET', '/api/v1/watches'));
      const data = await res.json();
      expect(res.status).toBe(200);
      expect(data.success).toBe(true);
      expect(data.data).toHaveLength(1);
      expect(data.data[0].label).toBe('USDT transfers');
    });
  });

  describe('POST', () => {
    it('creates a watch from an event signature, hashing topic0 server-side', async () => {
      mockQuery.mockResolvedValue({ rows: [{ ...watchRow(), created: true }] });
      const res = await POST(createAuthenticatedRequest('POST', '/api/v1/watches', { body: validBody }));
      const data = await res.json();

      expect(res.status).toBe(201);
      expect(data.success).toBe(true);

      const [sql, params] = mockQuery.mock.calls[0];
      expect(sql).toContain('INSERT INTO skynet.contract_watches');
      // parameterised — the label never appears in the SQL text
      expect(sql).not.toContain('USDT');
      expect(params[1]).toBe(TRANSFER_TOPIC0);
      expect(params[2]).toBe('Transfer(address,address,uint256)');
      expect(params[3]).toBe('USDT transfers');
    });

    it('accepts a raw topic0 without a signature', async () => {
      mockQuery.mockResolvedValue({ rows: [{ ...watchRow(), created: true }] });
      const res = await POST(createAuthenticatedRequest('POST', '/api/v1/watches', {
        body: { address: validBody.address, topic0: TRANSFER_TOPIC0.toUpperCase().replace('0X', '0x'), label: 'raw topic' },
      }));
      expect(res.status).toBe(201);
      const [, params] = mockQuery.mock.calls[0];
      expect(params[1]).toBe(TRANSFER_TOPIC0); // lowercased
      expect(params[2]).toBeNull();
    });

    it('normalises xdc-prefixed addresses to 0x', async () => {
      mockQuery.mockResolvedValue({ rows: [{ ...watchRow(), created: true }] });
      const res = await POST(createAuthenticatedRequest('POST', '/api/v1/watches', {
        body: { ...validBody, address: 'xdc' + 'a'.repeat(40) },
      }));
      expect(res.status).toBe(201);
      const [, params] = mockQuery.mock.calls[0];
      expect(params[0]).toBe('0x' + 'a'.repeat(40));
    });

    it('returns 200 + deduplicated when the watch already exists', async () => {
      mockQuery.mockResolvedValue({ rows: [{ ...watchRow(), created: false }] });
      const res = await POST(createAuthenticatedRequest('POST', '/api/v1/watches', { body: validBody }));
      const data = await res.json();
      expect(res.status).toBe(200);
      expect(data.deduplicated).toBe(true);
    });

    it('rejects an invalid address with 400', async () => {
      const res = await POST(createAuthenticatedRequest('POST', '/api/v1/watches', {
        body: { ...validBody, address: '0xnotanaddress' },
      }));
      expect(res.status).toBe(400);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('rejects a missing topic0 AND signature with 400', async () => {
      const res = await POST(createAuthenticatedRequest('POST', '/api/v1/watches', {
        body: { address: validBody.address, label: 'no topic' },
      }));
      expect(res.status).toBe(400);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('rejects an unsupported chain_id with 400', async () => {
      const res = await POST(createAuthenticatedRequest('POST', '/api/v1/watches', {
        body: { ...validBody, chain_id: 1 },
      }));
      expect(res.status).toBe(400);
    });

    it('accepts any chain with a configured RPC endpoint (#495)', async () => {
      mockQuery.mockResolvedValue({ rows: [{ ...watchRow({ chain_id: 51 }), created: true }] });
      const res = await POST(createAuthenticatedRequest('POST', '/api/v1/watches', {
        body: { ...validBody, chain_id: 51 },
      }));
      expect(res.status).toBe(201);
      const [, params] = mockQuery.mock.calls[0];
      expect(params[4]).toBe(51);
    });

    it('rejects a registry chain without a configured RPC endpoint (devnet 5151)', async () => {
      const res = await POST(createAuthenticatedRequest('POST', '/api/v1/watches', {
        body: { ...validBody, chain_id: 5151 },
      }));
      expect(res.status).toBe(400);
      expect(mockQuery).not.toHaveBeenCalled();
    });
  });

  describe('PATCH', () => {
    it('toggles is_active and clears the errored state on re-activation', async () => {
      mockQuery.mockResolvedValue({ rows: [watchRow({ is_active: true, last_error: null })] });
      const res = await PATCH(createAuthenticatedRequest('PATCH', '/api/v1/watches?id=7', {
        body: { is_active: true },
      }));
      expect(res.status).toBe(200);
      const [sql, params] = mockQuery.mock.calls[0];
      expect(sql).toContain('UPDATE skynet.contract_watches');
      expect(params[0]).toBe('7');
      expect(params[3]).toBe(true);
    });

    it('returns 404 for a missing watch', async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      const res = await PATCH(createAuthenticatedRequest('PATCH', '/api/v1/watches?id=99', {
        body: { severity: 'critical' },
      }));
      expect(res.status).toBe(404);
    });

    it('rejects a non-numeric id with 400', async () => {
      const res = await PATCH(createAuthenticatedRequest('PATCH', '/api/v1/watches?id=abc', {
        body: { is_active: false },
      }));
      expect(res.status).toBe(400);
    });
  });

  describe('DELETE', () => {
    it('deletes a watch', async () => {
      mockQuery.mockResolvedValue({ rows: [{ id: 7 }] });
      const res = await DELETE(createAuthenticatedRequest('DELETE', '/api/v1/watches?id=7'));
      const data = await res.json();
      expect(res.status).toBe(200);
      expect(data.success).toBe(true);
      const [sql, params] = mockQuery.mock.calls[0];
      expect(sql).toContain('DELETE FROM skynet.contract_watches');
      expect(params[0]).toBe('7');
    });

    it('returns 404 when the watch does not exist', async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      const res = await DELETE(createAuthenticatedRequest('DELETE', '/api/v1/watches?id=7'));
      expect(res.status).toBe(404);
    });
  });
});
