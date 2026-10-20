/** #1168: report emails carry the unsubscribe link and List-Unsubscribe header. */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mockQuery } from '@/lib/test-utils';

const sendMail = vi.fn();
vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail: (...a: unknown[]) => sendMail(...a) }) },
}));

import { deliverOperatorReport } from '@/lib/operator-reports';

const sub = { id: 7, operatorId: 1, operatorName: 'Op', email: 'ops@example.com', schedule: 'monthly', dayOfMonth: 1, slaTargetPercent: 99.9, enabled: true, createdAt: '', updatedAt: '' } as never;
const report = {
  id: 11,
  subscriptionId: 7,
  periodStart: '2026-09-01T00:00:00.000Z',
  periodEnd: '2026-10-01T00:00:00.000Z',
  status: 'generated',
  attempts: 0,
  lastError: null,
  generatedAt: '',
  deliveredAt: null,
  summary: {
    operatorName: 'Op',
    periodStart: '2026-09-01T00:00:00.000Z',
    slaTargetPercent: 99.9,
    totals: { masternodeCount: 1, slaBreaches: 0, rewardXdc: '1', epochCount: 1, rewardUsd: null, alertsTriggered: 0, criticalAlerts: 0 },
  },
} as never;

describe('deliverOperatorReport unsubscribe link (#1168)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.SMTP_HOST = 'smtp.example.com';
    process.env.SMTP_USER = 'u';
    process.env.SMTP_PASS = 'p';
    process.env.REPORT_UNSUBSCRIBE_SECRET = 'test-secret-for-unsubscribe-tokens';
    process.env.DASHBOARD_URL = 'https://sky.example.com';
    mockQuery.mockResolvedValue(Object.assign([{ pdf: Buffer.from('%PDF') }], { rows: [] }));
    sendMail.mockResolvedValue({});
  });
  afterEach(() => {
    for (const k of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'REPORT_UNSUBSCRIBE_SECRET', 'DASHBOARD_URL']) delete process.env[k];
  });

  it('sets the header and the body link, both pointing at the confirm page for THIS subscription', async () => {
    expect(await deliverOperatorReport(sub, report)).toBe(true);
    const mail = sendMail.mock.calls[0]![0];
    const header = mail.headers['List-Unsubscribe'] as string;
    expect(header).toMatch(/^<https:\/\/sky\.example\.com\/api\/v1\/reports\/unsubscribe\?token=7\.[A-Za-z0-9_-]{43}>$/);
    expect(mail.text).toContain(header.slice(1, -1));
  });

  it('sends the report without a link or header when unsubscribe is not configured', async () => {
    delete process.env.REPORT_UNSUBSCRIBE_SECRET;
    expect(await deliverOperatorReport(sub, report)).toBe(true);
    const mail = sendMail.mock.calls[0]![0];
    expect(mail.headers).toBeUndefined();
    expect(mail.text).not.toContain('Stop receiving');
  });
});
