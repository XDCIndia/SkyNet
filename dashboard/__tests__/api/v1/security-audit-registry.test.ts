/**
 * Tests for the #665 security audit registry + disclosure feed API surface:
 *
 * GET  /api/v1/security/audits       — public merged audit registry
 *        (curated + skynet.security_audits, migration 207) with a freshness
 *        summary and the curated bug-bounty program list;
 * POST /api/v1/security/audits       — authenticated audit registration,
 *        validated server-side and upserted by audit_id;
 * GET  /api/v1/security/disclosures  — public disclosure feed items with
 *        severity/limit filters;
 * POST /api/v1/security/disclosures  — authenticated out-of-band feed scan.
 *
 * The DB layer is mocked; the pure validation/parsing logic is covered by
 * __tests__/lib/security-audit-registry.test.ts.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { GET as getAudits, POST as postAudit } from '@/app/api/v1/security/audits/route';
import { GET as getDisclosures, POST as scanDisclosures } from '@/app/api/v1/security/disclosures/route';
import { createMockRequest, createAuthenticatedRequest, mockQuery } from '@/lib/test-utils';

const VALID_AUDIT = {
  id: 'examplesec-xdc-core-2026-01',
  firm: 'ExampleSec',
  scope: 'XDC core protocol',
  auditDate: '2026-01-15',
  reportUrl: 'https://reports.example.com/xdc-core.pdf',
  status: 'completed',
  findings: { critical: 0, high: 1, medium: 2, low: 3 },
  notes: 'annual audit',
};

const STORED_AUDIT_ROW = {
  id: '3',
  audit_id: 'stored-audit-2025',
  firm: 'StoredFirm',
  scope: 'bridge contracts',
  audit_date: '2025-06-01',
  report_url: 'https://stored.example.com/report.pdf',
  status: 'completed',
  findings_critical: 1,
  findings_high: 0,
  findings_medium: 0,
  findings_low: 0,
  source: 'operator',
  notes: null,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
};

describe('GET /api/v1/security/audits (#665)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('serves the merged registry without auth (public dashboard read)', async () => {
    mockQuery.mockResolvedValueOnce([STORED_AUDIT_ROW]);

    const res = await getAudits(createMockRequest('GET', '/api/v1/security/audits'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.storageReady).toBe(true);
    // curated placeholder + stored row, newest first
    expect(body.data.audits.map((a: any) => a.id)).toEqual(['stored-audit-2025', 'registry-placeholder']);
    expect(body.data.summary.total).toBe(2);
    expect(body.data.summary.byStatus.completed).toBe(1);
    expect(body.data.bugBountyPrograms.length).toBeGreaterThan(0);

    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toContain('FROM skynet.security_audits');
  });

  it('serves the curated registry with storageReady:false when migration 207 is missing', async () => {
    mockQuery.mockRejectedValueOnce(new Error('relation "skynet.security_audits" does not exist'));

    const res = await getAudits(createMockRequest('GET', '/api/v1/security/audits'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.storageReady).toBe(false);
    expect(body.data.audits.map((a: any) => a.id)).toEqual(['registry-placeholder']);
  });
});

describe('POST /api/v1/security/audits (#665)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('returns 401 without a token', async () => {
    const res = await postAudit(createMockRequest('POST', '/api/v1/security/audits', { body: VALID_AUDIT }));
    expect(res.status).toBe(401);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('persists a valid registration (upsert keyed by audit_id)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });

    const res = await postAudit(
      createAuthenticatedRequest('POST', '/api/v1/security/audits', { body: VALID_AUDIT }),
    );
    const body = await res.json();

    expect(res.status).toBe(201);
    expect(body.success).toBe(true);
    expect(body.data.persisted).toBe(true);
    expect(body.data.audit).toMatchObject({
      id: VALID_AUDIT.id,
      firm: 'ExampleSec',
      status: 'completed',
      findings: { critical: 0, high: 1, medium: 2, low: 3 },
      source: 'operator',
    });

    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('INSERT INTO skynet.security_audits');
    expect(sql).toContain('ON CONFLICT (audit_id) DO UPDATE');
    expect(params[0]).toBe(VALID_AUDIT.id);
    expect(params[5]).toBe('completed');
  });

  it('rejects semantically invalid registrations with 400', async () => {
    const res = await postAudit(
      createAuthenticatedRequest('POST', '/api/v1/security/audits', {
        body: { ...VALID_AUDIT, reportUrl: 'http://insecure.example.com/report.pdf' },
      }),
    );
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error).toMatch(/Invalid audit registration/);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects malformed bodies with 400', async () => {
    const res = await postAudit(
      createAuthenticatedRequest('POST', '/api/v1/security/audits', {
        body: { id: 'x'.repeat(100) },
      }),
    );
    expect(res.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('returns 503 when migration 207 is not applied', async () => {
    mockQuery.mockRejectedValueOnce(
      Object.assign(new Error('relation "skynet.security_audits" does not exist'), { code: '42P01' }),
    );

    const res = await postAudit(
      createAuthenticatedRequest('POST', '/api/v1/security/audits', { body: VALID_AUDIT }),
    );
    const body = await res.json();

    expect(res.status).toBe(503);
    expect(body.success).toBe(false);
    expect(body.error).toMatch(/migration 207/);
  });
});

describe('GET /api/v1/security/disclosures (#665)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('serves stored disclosures without auth (public dashboard read)', async () => {
    mockQuery.mockResolvedValueOnce([
      {
        id: '1',
        advisory_id: 'CVE-2026-1234',
        title: 'Remote DoS in p2p layer',
        severity: 'high',
        url: 'https://advisories.example.com/CVE-2026-1234',
        source: 'github-advisories',
        published_at: '2026-07-01T00:00:00Z',
        first_seen_at: '2026-07-02T00:00:00Z',
        last_seen_at: '2026-07-27T00:00:00Z',
      },
    ]);

    const res = await getDisclosures(createMockRequest('GET', '/api/v1/security/disclosures'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.storageReady).toBe(true);
    expect(body.data.disclosures).toHaveLength(1);
    expect(body.data.disclosures[0]).toMatchObject({ advisory_id: 'CVE-2026-1234', severity: 'high' });
    expect(body.data.feeds.available.length).toBeGreaterThan(0);

    const [sql] = mockQuery.mock.calls[0];
    expect(sql).toContain('FROM skynet.security_disclosures');
  });

  it('applies the severity filter', async () => {
    mockQuery.mockResolvedValueOnce([]);

    const res = await getDisclosures(
      createMockRequest('GET', '/api/v1/security/disclosures?severity=critical&limit=50'),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(sql).toContain('WHERE severity = $2');
    expect(params).toEqual([50, 'critical']);
  });

  it('rejects invalid severity and limit filters with 400', async () => {
    const badSeverity = await getDisclosures(
      createMockRequest('GET', '/api/v1/security/disclosures?severity=severe'),
    );
    expect(badSeverity.status).toBe(400);

    const badLimit = await getDisclosures(
      createMockRequest('GET', '/api/v1/security/disclosures?limit=0'),
    );
    expect(badLimit.status).toBe(400);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('degrades to storageReady:false when migration 207 is missing', async () => {
    mockQuery.mockRejectedValueOnce(new Error('relation "skynet.security_disclosures" does not exist'));

    const res = await getDisclosures(createMockRequest('GET', '/api/v1/security/disclosures'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.storageReady).toBe(false);
    expect(body.data.disclosures).toEqual([]);
  });
});

describe('POST /api/v1/security/disclosures (#665)', () => {
  beforeEach(() => {
    mockQuery.mockReset();
  });

  it('returns 401 without a token', async () => {
    const res = await scanDisclosures(createMockRequest('POST', '/api/v1/security/disclosures'));
    expect(res.status).toBe(401);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('triggers a scan and returns the summary (no feeds enabled by default)', async () => {
    const res = await scanDisclosures(createAuthenticatedRequest('POST', '/api/v1/security/disclosures'));
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({
      feedsFetched: 0,
      feedsFailed: 0,
      advisoriesLoaded: 0,
      advisoriesPersisted: 0,
      alertsRaised: 0,
      storageReady: true,
    });
  });
});
