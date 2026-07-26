/**
 * Integration tests for GET/POST/PUT/DELETE /api/v1/alerts/rules
 *
 * Auth was added to this route by PR #197 (closes #186). All four verbs
 * now require a valid bearer token. Tests below mirror the structure of
 * channels.test.ts: for each verb, prove 401 without auth + 401 with bogus
 * bearer + happy path with auth + at least one validation-failure case.
 *
 * Route still has a separate bug (zod rejects `null` from `searchParams.get`
 * when no query param is supplied); PR #197 also fixed that via `?? undefined`
 * coercion, so unfiltered GET now returns the full list.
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
// GET /api/v1/alerts/rules — auth required (#186 / #197)
// ---------------------------------------------------------------------------

describe('GET /api/v1/alerts/rules', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 401 without an Authorization header', async () => {
    const req = createMockRequest('GET', 'http://localhost/api/v1/alerts/rules');
    const res = await GET(req, {} as never);
    expect(res.status).toBe(401);
  });

  it('returns 401 with a bogus bearer token', async () => {
    const req = createMockRequest('GET', 'http://localhost/api/v1/alerts/rules', {
      headers: { authorization: 'Bearer not-a-real-key' },
    });
    const res = await GET(req, {} as never);
    expect(res.status).toBe(401);
  });

  it('returns 200 + rule list when authenticated (no filters)', async () => {
    mockQuery.mockResolvedValue([dbRule]);

    const req = createAuthenticatedRequest('GET', 'http://localhost/api/v1/alerts/rules');
    const res = await GET(req, {} as never);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data).toHaveLength(1);
    expect(body.data[0].id).toBe(RULE_ID);
  });

  it('returns 200 with severity filter applied', async () => {
    mockQuery.mockResolvedValue([dbRule]);

    const req = createAuthenticatedRequest(
      'GET',
      'http://localhost/api/v1/alerts/rules?severity=critical',
    );
    const res = await GET(req, {} as never);
    expect(res.status).toBe(200);
  });

  it('returns 200 with both nodeId and severity supplied', async () => {
    mockQuery.mockResolvedValue([dbRule]);

    const req = createAuthenticatedRequest(
      'GET',
      `http://localhost/api/v1/alerts/rules?nodeId=${NODE_ID}&severity=critical`,
    );
    const res = await GET(req, {} as never);
    expect(res.status).toBe(200);
  });

  it('returns 500 for an invalid severity value (ZodError → 500)', async () => {
    const req = createAuthenticatedRequest(
      'GET',
      'http://localhost/api/v1/alerts/rules?severity=not-a-real-severity',
    );
    const res = await GET(req, {} as never);
    expect(res.status).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// POST /api/v1/alerts/rules — auth required
// ---------------------------------------------------------------------------

describe('POST /api/v1/alerts/rules', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 401 without an Authorization header', async () => {
    const req = createMockRequest('POST', 'http://localhost/api/v1/alerts/rules', {
      body: validRuleBody,
    });
    const res = await POST(req, {} as never);
    expect(res.status).toBe(401);
  });

  it('returns 401 with a bogus bearer token', async () => {
    const req = createMockRequest('POST', 'http://localhost/api/v1/alerts/rules', {
      headers: { authorization: 'Bearer bogus' },
      body: validRuleBody,
    });
    const res = await POST(req, {} as never);
    expect(res.status).toBe(401);
  });

  it('creates a rule with a valid body when authenticated (201)', async () => {
    mockWithTransaction.mockImplementation(async (fn: any) => {
      const client = {
        query: vi
          .fn()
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
    expect(body.data.id).toBe(RULE_ID);
  });

  it('creates a rule with no channelIds (optional field)', async () => {
    mockWithTransaction.mockImplementation(async (fn: any) => {
      const client = {
        query: vi.fn().mockResolvedValueOnce({ rows: [dbRule] }),
      };
      return fn(client);
    });

    const { channelIds, ...bodyWithoutChannels } = validRuleBody;
    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v1/alerts/rules', {
      body: bodyWithoutChannels,
    });
    const res = await POST(req, {} as never);
    expect(res.status).toBe(201);
  });

  it('returns 500 when body has invalid conditionType (ZodError → 500)', async () => {
    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v1/alerts/rules', {
      body: { ...validRuleBody, conditionType: 'not-a-real-condition' },
    });
    const res = await POST(req, {} as never);
    expect(res.status).toBe(500);
  });

  it('returns 500 when name is missing (required field)', async () => {
    const { name, ...bodyWithoutName } = validRuleBody;
    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v1/alerts/rules', {
      body: bodyWithoutName,
    });
    const res = await POST(req, {} as never);
    expect(res.status).toBe(500);
  });

  it('returns 500 when thresholdValue is non-positive', async () => {
    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v1/alerts/rules', {
      body: { ...validRuleBody, thresholdValue: -5 },
    });
    const res = await POST(req, {} as never);
    expect(res.status).toBe(500);
  });

  // #640 — composite Boolean monitors
  const compositeBody = {
    name: 'Hot node composite',
    conditionType: 'composite',
    thresholdValue: 1,
    expression: {
      op: 'and',
      conditions: [
        { type: 'cpu_usage', threshold: 90 },
        { type: 'disk_usage', threshold: 85 },
      ],
    },
    groupBy: ['tag'],
    forDurationMinutes: 10,
  };

  it('creates a composite rule with expression + groupBy (201)', async () => {
    let insertParams: unknown[] | undefined;
    mockWithTransaction.mockImplementation(async (fn: any) => {
      const client = {
        query: vi.fn().mockImplementation(async (_sql: string, params: unknown[]) => {
          insertParams = params;
          return { rows: [{ ...dbRule, condition_type: 'composite' }] };
        }),
      };
      return fn(client);
    });

    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v1/alerts/rules', {
      body: compositeBody,
    });
    const res = await POST(req, {} as never);
    expect(res.status).toBe(201);
    // expression persisted as JSON, group_by as a text[] param
    expect(insertParams).toContain(JSON.stringify(compositeBody.expression));
    expect(insertParams).toContainEqual(['tag']);
    expect(insertParams).toContain(10);
  });

  it('returns 500 for a composite rule without an expression', async () => {
    const { expression, ...noExpr } = compositeBody;
    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v1/alerts/rules', {
      body: noExpr,
    });
    const res = await POST(req, {} as never);
    expect(res.status).toBe(500);
  });

  it('returns 500 when expression is set on a non-composite rule', async () => {
    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v1/alerts/rules', {
      body: { ...validRuleBody, expression: { type: 'cpu_usage', threshold: 90 } },
    });
    const res = await POST(req, {} as never);
    expect(res.status).toBe(500);
  });

  it('returns 500 for an invalid expression tree', async () => {
    const req = createAuthenticatedRequest('POST', 'http://localhost/api/v1/alerts/rules', {
      body: { ...compositeBody, expression: { op: 'xor', conditions: [{ type: 'cpu_usage', threshold: 1 }] } },
    });
    const res = await POST(req, {} as never);
    expect(res.status).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// PUT /api/v1/alerts/rules — auth required
// ---------------------------------------------------------------------------

describe('PUT /api/v1/alerts/rules', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 401 without an Authorization header', async () => {
    const req = createMockRequest('PUT', 'http://localhost/api/v1/alerts/rules', {
      body: { id: RULE_ID, isActive: false },
    });
    const res = await PUT(req, {} as never);
    expect(res.status).toBe(401);
  });

  it('returns 401 with a bogus bearer token', async () => {
    const req = createMockRequest('PUT', 'http://localhost/api/v1/alerts/rules', {
      headers: { authorization: 'Bearer bogus' },
      body: { id: RULE_ID, isActive: false },
    });
    const res = await PUT(req, {} as never);
    expect(res.status).toBe(401);
  });

  it('returns 400 without an id field when authenticated', async () => {
    const req = createAuthenticatedRequest('PUT', 'http://localhost/api/v1/alerts/rules', {
      body: { isActive: false },
    });
    const res = await PUT(req, {} as never);
    expect(res.status).toBe(400);
  });

  it('updates a rule with a valid id when authenticated (200)', async () => {
    mockWithTransaction.mockImplementation(async (fn: any) => {
      const client = {
        query: vi
          .fn()
          .mockResolvedValueOnce({ rows: [dbRule] })
          .mockResolvedValueOnce({ rows: [] }),
      };
      return fn(client);
    });

    const req = createAuthenticatedRequest('PUT', 'http://localhost/api/v1/alerts/rules', {
      body: { id: RULE_ID, isActive: false, channelIds: [CHANNEL_ID] },
    });
    const res = await PUT(req, {} as never);
    expect(res.status).toBe(200);
  });

  it('returns 500 when rule is not found (transaction throws)', async () => {
    mockWithTransaction.mockImplementation(async (fn: any) => {
      const client = {
        query: vi.fn().mockResolvedValueOnce({ rows: [] }),
      };
      return fn(client);
    });

    const req = createAuthenticatedRequest('PUT', 'http://localhost/api/v1/alerts/rules', {
      body: { id: RULE_ID, isActive: false },
    });
    const res = await PUT(req, {} as never);
    expect(res.status).toBe(500);
  });
});

// ---------------------------------------------------------------------------
// DELETE /api/v1/alerts/rules — auth required
// ---------------------------------------------------------------------------

describe('DELETE /api/v1/alerts/rules', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 401 without an Authorization header', async () => {
    const req = createMockRequest(
      'DELETE',
      `http://localhost/api/v1/alerts/rules?id=${RULE_ID}`,
    );
    const res = await DELETE(req, {} as never);
    expect(res.status).toBe(401);
  });

  it('returns 401 with a bogus bearer token', async () => {
    const req = createMockRequest(
      'DELETE',
      `http://localhost/api/v1/alerts/rules?id=${RULE_ID}`,
      { headers: { authorization: 'Bearer bogus' } },
    );
    const res = await DELETE(req, {} as never);
    expect(res.status).toBe(401);
  });

  it('returns 400 when id query param is missing', async () => {
    const req = createAuthenticatedRequest(
      'DELETE',
      'http://localhost/api/v1/alerts/rules',
    );
    const res = await DELETE(req, {} as never);
    expect(res.status).toBe(400);
  });

  it('deletes a rule when authenticated', async () => {
    mockWithTransaction.mockImplementation(async (fn: any) => {
      const client = { query: vi.fn().mockResolvedValue({ rows: [] }) };
      return fn(client);
    });

    const req = createAuthenticatedRequest(
      'DELETE',
      `http://localhost/api/v1/alerts/rules?id=${RULE_ID}`,
    );
    const res = await DELETE(req, {} as never);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.success).toBe(true);
  });
});
