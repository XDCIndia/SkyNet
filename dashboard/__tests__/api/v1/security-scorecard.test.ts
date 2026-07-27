/**
 * Tests for the #684 operator security scorecard API surface:
 * GET  /api/v1/security/scorecard — public control catalog (+ optional
 *        submission history from skynet.operator_security_assessments,
 *        migration 189);
 * POST /api/v1/security/scorecard — authenticated submission, scored
 *        server-side and snapshotted to migration 189. The DB layer is
 *        mocked; the scoring math is covered by
 *        __tests__/lib/operator-scorecard.test.ts.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { GET, POST } from '@/app/api/v1/security/scorecard/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';
import { SCORECARD_CONTROLS } from '@/lib/operator-scorecard';

const VALID_BODY = {
  operator: 'xdc-operator-01',
  nodeId: 'node-abc',
  answers: Object.fromEntries(SCORECARD_CONTROLS.map((c) => [c.id, c.maxLevel])),
  notes: 'annual review',
};

describe('GET /api/v1/security/scorecard (#684)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('serves the control catalog without auth (public dashboard read)', async () => {
    const res = await GET(createMockRequest('GET', '/api/v1/security/scorecard'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.catalog.aspects.length).toBeGreaterThan(0);
    expect(body.data.catalog.controls.length).toBeGreaterThan(0);
    const control = body.data.catalog.controls[0];
    expect(control).toHaveProperty('id');
    expect(control).toHaveProperty('levels');
    expect(control.levels).toHaveLength(control.maxLevel);
    expect(body.data.history).toBeUndefined();
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('serves the submission history when ?history=N is given', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: '2',
          operator: 'xdc-operator-01',
          node_id: 'node-abc',
          score: 88,
          certified_level: 2,
          submitted_at: '2026-07-27T00:00:00Z',
        },
      ],
    });

    const res = await GET(createMockRequest('GET', '/api/v1/security/scorecard?history=10'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.history).toHaveLength(1);
    expect(body.data.history[0]).toMatchObject({
      id: 2,
      operator: 'xdc-operator-01',
      nodeId: 'node-abc',
      score: 88,
      certifiedLevel: 2,
      certifiedLevelLabel: 'Level II',
    });

    const [historySql, historyParams] = mockQuery.mock.calls[0];
    expect(historySql).toContain('FROM skynet.operator_security_assessments');
    expect(historyParams[0]).toBe(10);
  });

  it('omits history gracefully when migration 189 is not applied', async () => {
    mockQuery.mockRejectedValueOnce(
      Object.assign(new Error('relation does not exist'), { code: '42P01' })
    );

    const res = await GET(createMockRequest('GET', '/api/v1/security/scorecard?history=5'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.history).toEqual([]);
  });

  it('returns 400 for an out-of-range history filter', async () => {
    const res = await GET(createMockRequest('GET', '/api/v1/security/scorecard?history=0'));
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/security/scorecard (#684)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('returns 401 without a token', async () => {
    const res = await POST(createMockRequest('POST', '/api/v1/security/scorecard', { body: VALID_BODY }));
    expect(res.status).toBe(401);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('scores and persists a valid assessment', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: '7' }] });

    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/security/scorecard', { body: VALID_BODY })
    );
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body.success).toBe(true);
    expect(body.data.id).toBe(7);
    expect(body.data.score).toBe(100);
    expect(body.data.certifiedLevel).toBe(3);
    expect(body.data.certifiedLevelLabel).toBe('Level III');
    expect(body.data.gaps).toHaveLength(0);
    expect(body.data.persisted).toBe(true);
    expect(body.data.operator).toBe('xdc-operator-01');
    expect(body.data.aspectScores.length).toBeGreaterThan(0);

    const [insertSql, insertParams] = mockQuery.mock.calls[0];
    expect(insertSql).toContain('INSERT INTO skynet.operator_security_assessments');
    expect(insertParams[0]).toBe('xdc-operator-01');
    expect(insertParams[1]).toBe('node-abc');
    expect(insertParams[3]).toBe(100);
    expect(insertParams[4]).toBe(3);
  });

  it('defaults the operator label and scores partial answers with gaps', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: '8' }] });

    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/security/scorecard', {
        body: { answers: { 'km-signing-key-custody': 1 } },
      })
    );
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body.data.operator).toBe('anonymous');
    expect(body.data.score).toBeLessThan(100);
    expect(body.data.certifiedLevel).toBe(0);
    expect(body.data.gaps.length).toBeGreaterThan(0);
    expect(body.data.gaps[0]).toHaveProperty('nextLevelGuidance');
  });

  it('returns 400 for an unknown control id', async () => {
    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/security/scorecard', {
        body: { answers: { 'km-signing-key-custdoy': 2 } },
      })
    );
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error ?? JSON.stringify(body)).toContain('unknown control id');
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns 400 for a level above the control maxLevel', async () => {
    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/security/scorecard', {
        body: { answers: { 'nh-os-baseline': 3 } },
      })
    );
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns 400 when answers is missing entirely', async () => {
    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/security/scorecard', {
        body: { operator: 'xdc-operator-01' },
      })
    );
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('still returns the computed scorecard with persisted:false when migration 189 is missing', async () => {
    mockQuery.mockRejectedValueOnce(
      Object.assign(new Error('relation does not exist'), { code: '42P01' })
    );

    const res = await POST(
      createAuthenticatedRequest('POST', '/api/v1/security/scorecard', { body: VALID_BODY })
    );
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body.data.persisted).toBe(false);
    expect(body.data.id).toBeNull();
    expect(body.data.score).toBe(100);
  });
});
