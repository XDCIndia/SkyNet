/** #1168 signed one-click unsubscribe for operator report emails. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mockQuery } from '@/lib/test-utils';
import {
  buildUnsubscribeUrl,
  signUnsubscribeToken,
  verifyUnsubscribeToken,
} from '@/lib/report-unsubscribe';
import { GET } from '@/app/api/v1/reports/unsubscribe/route';
import { buildReportEmailText } from '@/lib/operator-reports';
import { NextRequest } from 'next/server';

const get = (qs: string) => GET(new NextRequest(`http://localhost/api/v1/reports/unsubscribe${qs}`));

describe('report unsubscribe token (#1168)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.REPORT_UNSUBSCRIBE_SECRET = 'test-secret-for-unsubscribe-tokens';
    process.env.DASHBOARD_URL = 'https://sky.example.com';
  });
  afterEach(() => {
    delete process.env.REPORT_UNSUBSCRIBE_SECRET;
    delete process.env.DASHBOARD_URL;
  });

  it('round-trips and is bound to one subscription id', () => {
    const t = signUnsubscribeToken(42)!;
    expect(verifyUnsubscribeToken(t)).toBe(42);
    // swapping the id while keeping another subscription's signature fails
    const forged = `43.${t.split('.')[1]}`;
    expect(verifyUnsubscribeToken(forged)).toBeNull();
  });

  it('rejects malformed, truncated and wrong-secret tokens', () => {
    const t = signUnsubscribeToken(42)!;
    expect(verifyUnsubscribeToken('')).toBeNull();
    expect(verifyUnsubscribeToken('42')).toBeNull();
    expect(verifyUnsubscribeToken(t.slice(0, -1))).toBeNull();
    expect(verifyUnsubscribeToken("42.'; DROP TABLE x;--")).toBeNull();
    process.env.REPORT_UNSUBSCRIBE_SECRET = 'a-different-secret-entirely-xxxxxxx';
    expect(verifyUnsubscribeToken(t)).toBeNull();
  });

  it('produces no link without a secret or without a public base URL', () => {
    expect(buildUnsubscribeUrl(1)).toMatch(/^https:\/\/sky\.example\.com\/api\/v1\/reports\/unsubscribe\?token=1\./);
    delete process.env.DASHBOARD_URL;
    expect(buildUnsubscribeUrl(1)).toBeNull();
    process.env.DASHBOARD_URL = 'https://sky.example.com';
    delete process.env.REPORT_UNSUBSCRIBE_SECRET;
    expect(buildUnsubscribeUrl(1)).toBeNull();
    expect(verifyUnsubscribeToken('1.' + 'a'.repeat(43))).toBeNull();
  });

  it('puts the link in the email body only when available', () => {
    const data = {
      operatorName: 'Op',
      periodStart: '2026-09-01T00:00:00.000Z',
      slaTargetPercent: 99.9,
      totals: { masternodeCount: 1, slaBreaches: 0, rewardXdc: '1', epochCount: 1, rewardUsd: null, alertsTriggered: 0, criticalAlerts: 0 },
    } as never;
    expect(buildReportEmailText(data, 'https://sky.example.com/u?token=1.x')).toContain('https://sky.example.com/u?token=1.x');
    expect(buildReportEmailText(data)).not.toContain('Stop receiving');
  });
});

describe('GET /api/v1/reports/unsubscribe (#1168)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.REPORT_UNSUBSCRIBE_SECRET = 'test-secret-for-unsubscribe-tokens';
  });
  afterEach(() => {
    delete process.env.REPORT_UNSUBSCRIBE_SECRET;
  });

  it('GET without confirm shows the confirm page and changes nothing (prefetch-safe)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ email: 'ops@example.com' }] });
    const token = signUnsubscribeToken(7)!;
    const res = await get(`?token=${encodeURIComponent(token)}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('ops@example.com');
    expect(html).toContain('Confirm unsubscribe');
    expect(mockQuery.mock.calls.every((c) => !String(c[0]).includes('UPDATE'))).toBe(true);
  });

  it('confirm=1 disables exactly that one subscription, with no login', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ email: 'ops@example.com' }] });
    const token = signUnsubscribeToken(7)!;
    const res = await get(`?token=${encodeURIComponent(token)}&confirm=1`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('unsubscribed');
    const [sql, params] = mockQuery.mock.calls[0]!;
    expect(sql).toContain('SET enabled = FALSE');
    expect(sql).toContain('WHERE id = $1');
    expect(params).toEqual([7]);
  });

  it('is idempotent for an already-disabled subscription', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [{ email: 'x@example.com' }] });
    const res = await get(`?token=${encodeURIComponent(signUnsubscribeToken(7)!)}&confirm=1`);
    expect(res.status).toBe(200);
  });

  it('unknown, forged and malformed tokens get the same generic page and touch nothing', async () => {
    const pages: string[] = [];
    // forged signature
    let res = await get(`?token=7.${'a'.repeat(43)}&confirm=1`);
    pages.push(await res.text());
    expect(res.status).toBe(404);
    // malformed
    res = await get('?token=garbage&confirm=1');
    pages.push(await res.text());
    expect(res.status).toBe(404);
    // missing
    res = await get('');
    pages.push(await res.text());
    // validly signed but the row is gone
    mockQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] });
    res = await get(`?token=${encodeURIComponent(signUnsubscribeToken(999)!)}&confirm=1`);
    pages.push(await res.text());
    expect(res.status).toBe(404);
    expect(new Set(pages).size).toBe(1);
  });

  it('escapes the email address in the confirm page', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ email: '"><script>x</script>@example.com' }] });
    const res = await get(`?token=${encodeURIComponent(signUnsubscribeToken(7)!)}`);
    expect(await res.text()).not.toContain('<script>');
  });
});
