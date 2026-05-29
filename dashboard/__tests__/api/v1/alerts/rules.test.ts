/**
 * Integration tests for GET/POST/PUT/DELETE /api/v1/alerts/rules
 *
 * IMPORTANT – auth gap documented here:
 * The /api/v1/alerts/rules route does NOT call authenticateRequest, so every
 * verb is currently reachable without any Authorization header. Tests that
 * assert the current 2xx-without-auth behaviour are marked clearly; the
 * it.todo stubs below record where auth should eventually be enforced
 * (tracked as follow-up issue #186; see PR body for details).
 *
 * ADDITIONAL ROUTE BUG documented here:
 * The GET handler passes searchParams.get('nodeId') / searchParams.get('severity')
 * directly into AlertRulesQuerySchema.parse(). These return null (not undefined)
 * when absent. Zod's .optional() accepts undefined but not null, so every GET
 * request that omits nodeId or severity currently returns 500.
 * Fix tracked in #186.
 *
 * Pattern follows #181's channels.test.ts.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GET, POST, PUT, DELETE } from '@/app/api/v1/alerts/rules/route';
import {
  createMockRequest,
  createAuthenticatedRequest,
  mockQuery,
  mockWithTransaction,
} from '@/lib/test-utils';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const RULE_ID = 'a1b2c3d4-0000-0000-0000-000000000001';
const NODE_ID = 'a1b2c3d4-0000-0000-0000-000000000002';
const CHANNEL_ID = 'a1b2c3d4-0000-0000-0000-000000000003';

const validRuleBody = {
  name: 'High CPU Alert',
  description: 'Fires when CPU usage exceeds threshold',
  nodeId: NODE_ID,
  conditionType: 'cpu_usage',
  thresholdValue: 90,
  durationMinutes: 5,
  severity: 'critical',
  isActive: true,
  channelIds: [CHANNEL_ID],
};

const dbRule = {
  id: RULE_ID,
  name: 'High CPU Alert',
  description: 'Fires when CPU usage exceeds threshold',
  node_id: NODE_ID,
  node_name: 'test-node',
  condition_type: 'cpu_usage',
  threshold_value: 90,
  duration_minutes: 5,
  severity: 'critical',
  is_active: true,
  channels: [{ id: CHANNEL_ID, name: 'ops-telegram', channelType: 'telegram' }],
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};

// ---------------------------------------------------------------------------
// GET /api/v1/alerts/rules
// ---------------------------------------------------------------------------

describe('GET /api/v1/alerts/rules', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // AUTH GAP: this route does not authenticate, so no 401 is returned.
  it.todo('should require auth — GET without Authorization header should return 401');
  it.todo('should require auth — GET with bogus bearer should return 401');

  // ROUTE BUG: searchParams.get() returns null (not undefined) when a query
  // param is absent. Zod .optional() accepts undefined but not null.
  // Fix tracked in #186. Tests below document current broken behaviour.

  it('returns 500 without query params — null from searchParams fails Zod .optional() (route bug #186)', async () => {
    const req = createMockRequest('GET', 'http://localhost/api/v1/alerts/rules');
    const res = await GET(req, {} as never);
    // ZodError (null ≠ undefined for optional fields) → withErrorHandling → 500.
    expect(res.status).toBe(500);
  });

  it('returns 500 without query params even when authenticated (same route bug #186)', async () => {
    const req = createAuthenticatedRequest('GET', 'http://localhost/api/v1/alerts/rules');
    const res = await GET(req, {} as never);
    expect(res.status).toBe(500);
  });

  it('returns 200 and rule list when both nodeId and severity are supplied (only working GET form today)', async () => {
    mockQuery.mockResolvedValue([dbRule]);

    const req = createAuthenticatedRequest(
      'GET',
      `http://localhost/api/v1/alerts/rules?nodeId=${NODE_ID}&severity=critical`
    );
    const res = await GET(req, {} as never);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(Array.isArray(body.data)).toBe(true);
    expect(body.data).toHaveLength(1);
    expect(body.data[0].id).toBe(RULE_ID);
    expect(mockQuery).toHaveBeenCalledOnce();
  });

  it('returns 200 with empty array when no rules match the filter', async () => {
    mockQuery.mockResolvedValue([]);

    const req = createAuthenticatedRequest(
      'GET',
      `http://localhost/api/v1/alerts/rules?nodeId=${NODE_ID}&severity=warning`
    );
    const res = await GET(req, {} as never);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual([]);
  });

  it('returns 200 WITHOUT auth when both nodeId and severity are supplied (current unauth behaviour)', async () => {
    mockQuery.mockResolvedValue([dbRule]);

    const req = createMockRequest(
      'GET',
      `http://localhost/api/v1/alerts/rules?nodeId=${NODE_ID}&severity=critical`
    );
    const res = await GET(req, {} as never);
    expect(res.status).toBe(200);
  });

  it('returns 500 for an invalid severity value (ZodError → 500, current behaviour)', async () => {
    // nodeId is a valid UUID so it passes; severity=INVALID_SEVERITY fails enum check.
    const req = createAuthenticatedRequest(
      'GET',
      `http://localhost/api/v1/alerts/rules?nodeId=${NODE_ID}&severity=INVALID_SEVERITY`
    );
    const res = await GET(req, {} as never);
    expect(res.status).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// POST /api/v1/alerts/rules
// ---------------------------------------------------------------------------

describe('POST /api/v1/alerts/rules', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // AUTH GAP: this route does not authenticate.
  it.todo('should require auth — POST without Authorization header should return 401');
  it.todo('should require auth — POST with bogus bearer should return 401');

  it('creates a rule WITHOUT an Authorization header (current unauth behaviour)', async () => {
    mockWithTransaction.mockImplementation(async (fn: (client: { query: ReturnType<typeof vi.fn> }) => Promise<unknown>) => {
      const client = {
        query: vi.fn()
          .mockResolvedValueOnce({ rows: [dbRule] }) // INSERT rule
          .mockResolvedValueOnce({ rows: [] }),       // INSERT channels
      };
      return fn(client);
    });

    const req = createMockRequest('POST', 'http://localhost/api/v1/alerts/rules', {
      body: validRuleBody,
    });
    const res = await POST(req, {} as never);

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.id).toBe(RULE_ID);
  });

  it('creates a rule with valid body when authenticated (201)', async () => {
    mockWithTransaction.mockImplementation(async (fn: (client: { query: ReturnType<typeof vi.fn> }) => Promise<unknown>) => {
      const client = {
        query: vi.fn()
          .mockResolvedValueOnce({ rows: [dbRule] })
          .mockResolvedValueOnce({ rows: [] }),
      };
      return fn(client);
    });

    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v1/alerts/rules', {
      body: validRuleBody,
    });
    const res = await POST(req, {} as never);

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.name).toBe('High CPU Alert');
  });

  it('creates a rule with no channelIds (optional field)', async () => {
    const ruleWithoutChannels = { ...validRuleBody };
    delete (ruleWithoutChannels as Partial<typeof validRuleBody>).channelIds;

    mockWithTransaction.mockImplementation(async (fn: (client: { query: ReturnType<typeof vi.fn> }) => Promise<unknown>) => {
      const client = {
        query: vi.fn().mockResolvedValueOnce({ rows: [{ ...dbRule, channels: [] }] }),
      };
      return fn(client);
    });

    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v1/alerts/rules', {
      body: ruleWithoutChannels,
    });
    const res = await POST(req, {} as never);
    expect(res.status).toBe(201);
  });

  it('returns 500 when body has invalid conditionType (ZodError → 500, current behaviour)', async () => {
    // conditionType is an enum; invalid value causes ZodError → not ApiError → 500.
    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v1/alerts/rules', {
      body: { ...validRuleBody, conditionType: 'invalid_condition' },
    });
    const res = await POST(req, {} as never);
    expect(res.status).toBe(500);
  });

  it('returns 500 when name is missing (required field, ZodError → 500, current behaviour)', async () => {
    const { name: _omitted, ...bodyWithoutName } = validRuleBody;
    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v1/alerts/rules', {
      body: bodyWithoutName,
    });
    const res = await POST(req, {} as never);
    expect(res.status).toBe(500);
  });

  it('returns 500 when thresholdValue is non-positive (ZodError → 500, current behaviour)', async () => {
    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v1/alerts/rules', {
      body: { ...validRuleBody, thresholdValue: -1 },
    });
    const res = await POST(req, {} as never);
    expect(res.status).toBe(500);
  });

  it('returns 500 when severity is invalid enum value (ZodError → 500, current behaviour)', async () => {
    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v1/alerts/rules', {
      body: { ...validRuleBody, severity: 'ultra_critical' },
    });
    const res = await POST(req, {} as never);
    expect(res.status).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// PUT /api/v1/alerts/rules
// ---------------------------------------------------------------------------

describe('PUT /api/v1/alerts/rules', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // AUTH GAP: this route does not authenticate.
  it.todo('should require auth — PUT without Authorization header should return 401');
  it.todo('should require auth — PUT with bogus bearer should return 401');

  it('returns 400 without an id field (no auth required currently)', async () => {
    const req = createMockRequest('PUT', 'http://localhost/api/v1/alerts/rules', {
      body: { name: 'Updated Name' },
    });
    const res = await PUT(req, {} as never);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/Rule ID is required/i);
  });

  it('returns 400 without an id field when authenticated', async () => {
    const req = createAuthenticatedRequest('PUT', 'http://localhost/api/v1/alerts/rules', {
      body: { name: 'Updated Name' },
    });
    const res = await PUT(req, {} as never);
    expect(res.status).toBe(400);
  });

  it('updates a rule with a valid id when authenticated (200)', async () => {
    const updatedRule = { ...dbRule, name: 'Updated Name' };
    mockWithTransaction.mockImplementation(async (fn: (client: { query: ReturnType<typeof vi.fn> }) => Promise<unknown>) => {
      const client = {
        query: vi.fn()
          .mockResolvedValueOnce({ rows: [updatedRule] }) // UPDATE rule
          .mockResolvedValueOnce({ rows: [] })             // DELETE old channels
          .mockResolvedValueOnce({ rows: [] }),            // INSERT new channels
      };
      return fn(client);
    });

    const req = createAuthenticatedRequest('PUT', 'http://localhost/api/v1/alerts/rules', {
      body: { id: RULE_ID, name: 'Updated Name', channelIds: [CHANNEL_ID] },
    });
    const res = await PUT(req, {} as never);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.name).toBe('Updated Name');
  });

  it('updates a rule WITHOUT an Authorization header (current unauth behaviour)', async () => {
    const updatedRule = { ...dbRule, is_active: false };
    mockWithTransaction.mockImplementation(async (fn: (client: { query: ReturnType<typeof vi.fn> }) => Promise<unknown>) => {
      const client = {
        query: vi.fn().mockResolvedValueOnce({ rows: [updatedRule] }),
      };
      return fn(client);
    });

    const req = createMockRequest('PUT', 'http://localhost/api/v1/alerts/rules', {
      body: { id: RULE_ID, isActive: false },
    });
    const res = await PUT(req, {} as never);
    expect(res.status).toBe(200);
  });

  it('returns 500 when rule is not found (transaction throws "Rule not found")', async () => {
    mockWithTransaction.mockImplementation(async (fn: (client: { query: ReturnType<typeof vi.fn> }) => Promise<unknown>) => {
      const client = {
        query: vi.fn().mockResolvedValueOnce({ rows: [] }), // UPDATE returns 0 rows
      };
      return fn(client);
    });

    const req = createAuthenticatedRequest('PUT', 'http://localhost/api/v1/alerts/rules', {
      body: { id: 'nonexistent-id', name: 'Foo' },
    });
    const res = await PUT(req, {} as never);
    // The handler throws Error('Rule not found') — not an ApiError → 500.
    expect(res.status).toBe(500);
  });

  it('returns 500 when conditionType is invalid enum in update body (ZodError → 500)', async () => {
    const req = createAuthenticatedRequest('PUT', 'http://localhost/api/v1/alerts/rules', {
      body: { id: RULE_ID, conditionType: 'bad_condition' },
    });
    const res = await PUT(req, {} as never);
    expect(res.status).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// DELETE /api/v1/alerts/rules
// ---------------------------------------------------------------------------

describe('DELETE /api/v1/alerts/rules', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // AUTH GAP: this route does not authenticate.
  it.todo('should require auth — DELETE without Authorization header should return 401');
  it.todo('should require auth — DELETE with bogus bearer should return 401');

  it('returns 400 when id query param is missing (no auth required currently)', async () => {
    const req = createMockRequest('DELETE', 'http://localhost/api/v1/alerts/rules');
    const res = await DELETE(req, {} as never);

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/Rule ID is required/i);
  });

  it('returns 400 when id query param is missing when authenticated', async () => {
    const req = createAuthenticatedRequest('DELETE', 'http://localhost/api/v1/alerts/rules');
    const res = await DELETE(req, {} as never);
    expect(res.status).toBe(400);
  });

  it('deletes a rule WITHOUT an Authorization header (current unauth behaviour)', async () => {
    mockWithTransaction.mockImplementation(async (fn: (client: { query: ReturnType<typeof vi.fn> }) => Promise<unknown>) => {
      const client = {
        query: vi.fn()
          .mockResolvedValueOnce({ rows: [] }) // DELETE rule_channels
          .mockResolvedValueOnce({ rows: [] }), // DELETE rule
      };
      return fn(client);
    });

    const req = createMockRequest(
      'DELETE',
      `http://localhost/api/v1/alerts/rules?id=${RULE_ID}`
    );
    const res = await DELETE(req, {} as never);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.message).toMatch(/deleted/i);
  });

  it('deletes a rule when authenticated (200)', async () => {
    mockWithTransaction.mockImplementation(async (fn: (client: { query: ReturnType<typeof vi.fn> }) => Promise<unknown>) => {
      const client = {
        query: vi.fn()
          .mockResolvedValueOnce({ rows: [] })
          .mockResolvedValueOnce({ rows: [] }),
      };
      return fn(client);
    });

    const req = createAuthenticatedRequest(
      'DELETE',
      `http://localhost/api/v1/alerts/rules?id=${RULE_ID}`
    );
    const res = await DELETE(req, {} as never);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    // Verify the transaction was called (channels deleted first, then rule).
    expect(mockWithTransaction).toHaveBeenCalledOnce();
  });
});
