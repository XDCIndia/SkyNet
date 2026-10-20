/**
 * Channel resume (#1165), template CRUD + preview (#1166), email test-send
 * (#1160) and rule runbook_url validation (#1172).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createMockRequest, createAuthenticatedRequest, mockQuery, mockWithTransaction } from '@/lib/test-utils';

const deliverToOnCallChannel = vi.fn();
vi.mock('@/lib/alert-drivers', async (orig) => ({
  ...(await orig<typeof import('@/lib/alert-drivers')>()),
  deliverToOnCallChannel: (...a: unknown[]) => deliverToOnCallChannel(...a),
}));

import { POST as resumePOST } from '@/app/api/v1/alerts/channels/[id]/resume/route';
import { GET as tplGET, PUT as tplPUT, DELETE as tplDELETE } from '@/app/api/v1/alerts/channels/[id]/template/route';
import { POST as previewPOST } from '@/app/api/v1/alerts/channels/[id]/template/preview/route';
import { POST as testPOST } from '@/app/api/v1/alerts/channels/test/route';
import { POST as rulesPOST } from '@/app/api/v1/alerts/rules/route';

const ID = '550e8400-e29b-41d4-a716-446655440000';
const ctx = (id = ID) => ({ params: Promise.resolve({ id }) });
const url = (suffix: string) => `http://localhost/api/v1/alerts/channels/${ID}/${suffix}`;

describe('POST channels/[id]/resume (#1165)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('401 without auth', async () => {
    const res = await resumePOST(createMockRequest('POST', url('resume')), ctx());
    expect(res.status).toBe(401);
  });

  it('400 for a non-uuid id', async () => {
    const res = await resumePOST(createAuthenticatedRequest('POST', url('resume')), ctx('nope'));
    expect(res.status).toBe(400);
  });

  it('404 when the channel does not exist', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const res = await resumePOST(createAuthenticatedRequest('POST', url('resume')), ctx());
    expect(res.status).toBe(404);
  });

  it('clears failure state and pause marker', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: ID }] });
    const res = await resumePOST(createAuthenticatedRequest('POST', url('resume')), ctx());
    expect(res.status).toBe(200);
    const sql = mockQuery.mock.calls[0]![0] as string;
    expect(sql).toContain('paused_at = NULL');
    expect(sql).toContain('consecutive_failures = 0');
    expect(sql).toContain('last_error = NULL');
  });
});

describe('channels/[id]/template (#1166)', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('PUT requires auth', async () => {
    const res = await tplPUT(createMockRequest('PUT', url('template'), { body: {} }), ctx());
    expect(res.status).toBe(401);
  });

  it('PUT rejects unknown placeholders with 400 and stores nothing', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: ID, channel_type: 'slack' }] }); // channelExists
    const res = await tplPUT(
      createAuthenticatedRequest('PUT', url('template'), {
        body: { firingBody: 'hi {bogus}', resolvedBody: 'ok {node}' },
      }),
      ctx()
    );
    expect(res.status).toBe(400);
    expect(mockQuery).toHaveBeenCalledTimes(1); // only the existence check
  });

  it('PUT rejects bodies over 2000 characters', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: ID, channel_type: 'slack' }] });
    const res = await tplPUT(
      createAuthenticatedRequest('PUT', url('template'), {
        body: { firingBody: 'x'.repeat(2001), resolvedBody: 'ok' },
      }),
      ctx()
    );
    expect(res.status).toBe(400);
  });

  it('PUT saves a channel template, or a rule override when ruleId is given', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: ID, channel_type: 'slack' }] })
      .mockResolvedValueOnce({ rows: [] });
    let res = await tplPUT(
      createAuthenticatedRequest('PUT', url('template'), {
        body: { firingBody: '{severity} {node}', resolvedBody: 'OK {node}' },
      }),
      ctx()
    );
    expect(res.status).toBe(200);
    expect(mockQuery.mock.calls[1]![0]).toContain('ON CONFLICT (channel_id) WHERE rule_id IS NULL');

    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: ID, channel_type: 'slack' }] })
      .mockResolvedValueOnce({ rows: [] });
    res = await tplPUT(
      createAuthenticatedRequest('PUT', url('template'), {
        body: { firingBody: '{node}', resolvedBody: '{node}', ruleId: 5 },
      }),
      ctx()
    );
    expect(res.status).toBe(200);
    expect(mockQuery.mock.calls[3]![0]).toContain('ON CONFLICT (channel_id, rule_id)');
    expect(mockQuery.mock.calls[3]![1]).toEqual([ID, 5, '{node}', '{node}']);
  });

  it('GET reports the default when nothing is stored', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: ID, channel_type: 'slack' }] })
      .mockResolvedValueOnce({ rows: [] });
    const res = await tplGET(createAuthenticatedRequest('GET', url('template')), ctx());
    const json = await res.json();
    expect(json.data).toMatchObject({ custom: false, scope: 'default', firingBody: null });
    expect(json.data.placeholders).toContain('runbook_url');
  });

  it('DELETE resets to the default', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: ID, channel_type: 'slack' }] })
      .mockResolvedValueOnce({ rows: [{ id: 'x' }] });
    const res = await tplDELETE(createAuthenticatedRequest('DELETE', url('template')), ctx());
    expect(res.status).toBe(200);
    expect((await res.json()).removed).toBe(true);
  });

  it('preview renders with the channel escaping and never delivers', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: ID, channel_type: 'telegram' }] });
    const res = await previewPOST(
      createAuthenticatedRequest('POST', url('template/preview'), {
        body: { body: '<b>{node}</b> {value}', vars: { node: 'a<b' } },
      }),
      ctx()
    );
    expect(res.status).toBe(200);
    expect((await res.json()).data.rendered).toBe('<b>a&lt;b</b> 97');
    expect(deliverToOnCallChannel).not.toHaveBeenCalled();
    expect(mockQuery).toHaveBeenCalledTimes(1);
  });

  it('preview rejects unknown placeholders', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: ID, channel_type: 'telegram' }] });
    const res = await previewPOST(
      createAuthenticatedRequest('POST', url('template/preview'), { body: { body: '{nope}' } }),
      ctx()
    );
    expect(res.status).toBe(400);
  });
});

describe('POST channels/test with an email channel (#1160)', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  const TEST_ID = '11111111-1111-4111-8111-111111111111';
  const emailChannel = {
    id: TEST_ID,
    name: 'mail',
    channel_type: 'email',
    config: { smtpHost: 'h' },
    is_active: true,
  };

  it('sends a real test through the email driver instead of reporting "not supported"', async () => {
    mockQuery.mockResolvedValueOnce(emailChannel);
    deliverToOnCallChannel.mockResolvedValueOnce(true);
    const res = await testPOST(
      createAuthenticatedRequest('POST', 'http://localhost/api/v1/alerts/channels/test', { body: { channelId: TEST_ID } })
    );
    const json = await res.json();
    expect(deliverToOnCallChannel).toHaveBeenCalledWith('email', emailChannel.config, expect.objectContaining({ title: 'SkyNet test alert' }));
    expect(json.data.delivered).toBe(true);
  });

  it('reports a delivery failure rather than success', async () => {
    mockQuery.mockResolvedValueOnce(emailChannel);
    deliverToOnCallChannel.mockResolvedValueOnce(false);
    const res = await testPOST(
      createAuthenticatedRequest('POST', 'http://localhost/api/v1/alerts/channels/test', { body: { channelId: TEST_ID } })
    );
    const json = await res.json();
    expect(json.data.delivered).toBe(false);
    expect(json.data.error).toContain('email delivery failed');
  });
});

describe('POST alerts/rules runbookUrl (#1172)', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  const base = { name: 'r', conditionType: 'disk_usage', thresholdValue: 90 };

  it.each(['javascript:alert(1)', 'ftp://example.com/x', 'not a url'])('rejects %s', async (bad) => {
    const res = await rulesPOST(
      createAuthenticatedRequest('POST', 'http://localhost/api/v1/alerts/rules', {
        body: { ...base, runbookUrl: bad },
      })
    );
    // Same ZodError -> 500 convention as the rest of this route (see rules.test.ts).
    expect(res.status).toBe(500);
    expect(mockWithTransaction).not.toHaveBeenCalled();
  });

  it('accepts an https runbookUrl and stores it in runbook_url', async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [{ id: 1 }] }) };
    mockWithTransaction.mockImplementationOnce(async (fn: (c: typeof client) => Promise<unknown>) => fn(client));
    const res = await rulesPOST(
      createAuthenticatedRequest('POST', 'http://localhost/api/v1/alerts/rules', {
        body: { ...base, runbookUrl: 'https://wiki.example/disk' },
      })
    );
    expect(res.status).toBe(201);
    const [sql, params] = client.query.mock.calls[0]!;
    expect(sql).toContain('runbook_url');
    expect(params).toContain('https://wiki.example/disk');
  });
});
