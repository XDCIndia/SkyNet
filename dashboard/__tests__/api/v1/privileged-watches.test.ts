import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET, POST, PATCH, DELETE } from '@/app/api/v1/privileged-watches/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';
import { eventTopic0 } from '@/lib/keccak256';

const validBody = {
  address: '0x' + 'a'.repeat(40),
  op_type: 'proxy_upgrade',
  label: 'Core bridge proxy',
  chain_id: 50,
  severity: 'critical',
};

function watchRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 7,
    address: '0x' + 'a'.repeat(40),
    op_type: 'proxy_upgrade',
    topic0: null,
    event_signature: null,
    label: 'Core bridge proxy',
    chain_id: 50,
    severity: 'critical',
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

describe('/api/v1/privileged-watches', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('authentication', () => {
    it('GET rejects unauthenticated requests with 401', async () => {
      const res = await GET(createMockRequest('GET', '/api/v1/privileged-watches'));
      expect(res.status).toBe(401);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('POST rejects unauthenticated requests with 401', async () => {
      const res = await POST(createMockRequest('POST', '/api/v1/privileged-watches', { body: validBody }));
      expect(res.status).toBe(401);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('PATCH rejects unauthenticated requests with 401', async () => {
      const res = await PATCH(createMockRequest('PATCH', '/api/v1/privileged-watches?id=7', { body: { is_active: false } }));
      expect(res.status).toBe(401);
    });

    it('DELETE rejects unauthenticated requests with 401', async () => {
      const res = await DELETE(createMockRequest('DELETE', '/api/v1/privileged-watches?id=7'));
      expect(res.status).toBe(401);
    });
  });

  describe('GET', () => {
    it('lists watches', async () => {
      mockQuery.mockResolvedValue([watchRow()]); // queryAll resolves to the rows array
      const res = await GET(createAuthenticatedRequest('GET', '/api/v1/privileged-watches'));
      const data = await res.json();
      expect(res.status).toBe(200);
      expect(data.success).toBe(true);
      expect(data.data).toHaveLength(1);
      expect(data.data[0].label).toBe('Core bridge proxy');
    });
  });

  describe('POST', () => {
    it('creates a standard-class watch with no custom topic', async () => {
      mockQuery.mockResolvedValue({ rows: [{ ...watchRow(), created: true }] });
      const res = await POST(createAuthenticatedRequest('POST', '/api/v1/privileged-watches', { body: validBody }));
      const data = await res.json();

      expect(res.status).toBe(201);
      expect(data.success).toBe(true);

      const [sql, params] = mockQuery.mock.calls[0];
      expect(sql).toContain('INSERT INTO skynet.privileged_op_watches');
      // parameterised — the label never appears in the SQL text
      expect(sql).not.toContain('Core bridge');
      // null topic0 → the poller scans the op class's standard event topics
      expect(params[1]).toBe('proxy_upgrade');
      expect(params[2]).toBeNull();
      expect(params[3]).toBeNull();
      expect(params[4]).toBe('Core bridge proxy');
    });

    it('hashes an event signature into topic0 server-side for param_update', async () => {
      mockQuery.mockResolvedValue({
        rows: [{ ...watchRow({ op_type: 'param_update' }), created: true }],
      });
      const res = await POST(createAuthenticatedRequest('POST', '/api/v1/privileged-watches', {
        body: {
          address: validBody.address,
          op_type: 'param_update',
          event_signature: 'MinStakeUpdated(uint256)',
          label: 'Validator stake floor',
        },
      }));
      expect(res.status).toBe(201);
      const [, params] = mockQuery.mock.calls[0];
      expect(params[1]).toBe('param_update');
      expect(params[2]).toBe(eventTopic0('MinStakeUpdated(uint256)'));
      expect(params[3]).toBe('MinStakeUpdated(uint256)');
    });

    it('rejects param_update without topic0 or event_signature with 400', async () => {
      const res = await POST(createAuthenticatedRequest('POST', '/api/v1/privileged-watches', {
        body: { address: validBody.address, op_type: 'param_update', label: 'no topic' },
      }));
      expect(res.status).toBe(400);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('normalises xdc-prefixed addresses to 0x', async () => {
      mockQuery.mockResolvedValue({ rows: [{ ...watchRow(), created: true }] });
      const res = await POST(createAuthenticatedRequest('POST', '/api/v1/privileged-watches', {
        body: { ...validBody, address: 'xdc' + 'a'.repeat(40) },
      }));
      expect(res.status).toBe(201);
      const [, params] = mockQuery.mock.calls[0];
      expect(params[0]).toBe('0x' + 'a'.repeat(40));
    });

    it('returns 200 + deduplicated when the watch already exists', async () => {
      mockQuery.mockResolvedValue({ rows: [{ ...watchRow(), created: false }] });
      const res = await POST(createAuthenticatedRequest('POST', '/api/v1/privileged-watches', { body: validBody }));
      const data = await res.json();
      expect(res.status).toBe(200);
      expect(data.deduplicated).toBe(true);
    });

    it('rejects an unknown op_type with 400', async () => {
      const res = await POST(createAuthenticatedRequest('POST', '/api/v1/privileged-watches', {
        body: { ...validBody, op_type: 'rug_pull' },
      }));
      expect(res.status).toBe(400);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('rejects an invalid address with 400', async () => {
      const res = await POST(createAuthenticatedRequest('POST', '/api/v1/privileged-watches', {
        body: { ...validBody, address: '0xnotanaddress' },
      }));
      expect(res.status).toBe(400);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('rejects an unsupported chain_id with 400', async () => {
      const res = await POST(createAuthenticatedRequest('POST', '/api/v1/privileged-watches', {
        body: { ...validBody, chain_id: 1 },
      }));
      expect(res.status).toBe(400);
    });
  });

  describe('PATCH', () => {
    it('toggles is_active and clears the errored state on re-activation', async () => {
      mockQuery.mockResolvedValue({ rows: [watchRow({ is_active: true, last_error: null })] });
      const res = await PATCH(createAuthenticatedRequest('PATCH', '/api/v1/privileged-watches?id=7', {
        body: { is_active: true },
      }));
      expect(res.status).toBe(200);
      const [sql, params] = mockQuery.mock.calls[0];
      expect(sql).toContain('UPDATE skynet.privileged_op_watches');
      expect(params[0]).toBe('7');
      expect(params[3]).toBe(true);
    });

    it('returns 404 for a missing watch', async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      const res = await PATCH(createAuthenticatedRequest('PATCH', '/api/v1/privileged-watches?id=99', {
        body: { severity: 'warning' },
      }));
      expect(res.status).toBe(404);
    });

    it('rejects a non-numeric id with 400', async () => {
      const res = await PATCH(createAuthenticatedRequest('PATCH', '/api/v1/privileged-watches?id=abc', {
        body: { is_active: false },
      }));
      expect(res.status).toBe(400);
    });
  });

  describe('DELETE', () => {
    it('deletes a watch', async () => {
      mockQuery.mockResolvedValue({ rows: [{ id: 7 }] });
      const res = await DELETE(createAuthenticatedRequest('DELETE', '/api/v1/privileged-watches?id=7'));
      const data = await res.json();
      expect(res.status).toBe(200);
      expect(data.success).toBe(true);
      const [sql, params] = mockQuery.mock.calls[0];
      expect(sql).toContain('DELETE FROM skynet.privileged_op_watches');
      expect(params[0]).toBe('7');
    });

    it('returns 404 when the watch does not exist', async () => {
      mockQuery.mockResolvedValue({ rows: [] });
      const res = await DELETE(createAuthenticatedRequest('DELETE', '/api/v1/privileged-watches?id=7'));
      expect(res.status).toBe(404);
    });
  });
});
