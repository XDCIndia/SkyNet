/**
 * #1160 email channel driver, #1172 deep-link/runbook payload shapes,
 * #1166 rendered-text override.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const sendEmailAlert = vi.fn();
vi.mock('@/lib/notifications', async (orig) => ({
  ...(await orig<typeof import('@/lib/notifications')>()),
  sendEmailAlert: (...args: unknown[]) => sendEmailAlert(...args),
}));
const loggerError = vi.fn();
vi.mock('@/lib/logger', () => ({
  logger: { error: (...a: unknown[]) => loggerError(...a), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
const guardedFetch = vi.fn();
vi.mock('@/lib/guarded-fetch', () => ({ guardedFetch: (...a: unknown[]) => guardedFetch(...a) }));

import {
  deliverToOnCallChannel,
  sendSlackAlert,
  sendDiscordAlert,
  sendPagerDutyAlert,
  sendOpsGenieAlert,
  type AlertDriverPayload,
} from '@/lib/alert-drivers';

const emailConfig = {
  smtpHost: 'smtp.example.com',
  smtpPort: 587,
  username: 'mailer',
  password: 'pw',
  fromAddress: 'alerts@example.com',
  toAddresses: ['a@example.com', 'b@example.com'],
  useTls: true,
};

const payload: AlertDriverPayload = {
  severity: 'critical',
  title: 'Disk <full>',
  message: 'disk at 97% & rising',
  nodeName: 'xdc-node-01',
  nodeId: 'n1',
  fingerprint: 'fp-1',
  status: 'active',
  url: 'https://sky.example.com/nodes/n1',
  runbookUrl: 'https://docs.example.com/disk-full',
};

const mockFetch = vi.fn();
global.fetch = mockFetch;

describe('email channel driver (#1160)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sendEmailAlert.mockResolvedValue(undefined);
  });

  it('sends one email per recipient through the existing SMTP sender with the channel SMTP account', async () => {
    expect(await deliverToOnCallChannel('email', emailConfig, payload)).toBe(true);
    expect(sendEmailAlert).toHaveBeenCalledTimes(2);
    const [to, subject, body, opts] = sendEmailAlert.mock.calls[0]!;
    expect(to).toBe('a@example.com');
    expect(subject).toBe('[SkyNet] FIRING CRITICAL: Disk <full>');
    expect(body).toContain('disk at 97% &amp; rising'); // node text escaped
    expect(body).toContain('&lt;full&gt;');
    expect(body).toContain('https://sky.example.com/nodes/n1');
    expect(body).toContain('https://docs.example.com/disk-full');
    expect(opts.smtp).toEqual({
      host: 'smtp.example.com',
      port: 587,
      user: 'mailer',
      pass: 'pw',
      from: 'alerts@example.com',
    });
  });

  it('shows the resolved status in subject and body', async () => {
    await deliverToOnCallChannel('email', emailConfig, { ...payload, status: 'resolved' });
    const [, subject, body] = sendEmailAlert.mock.calls[0]!;
    expect(subject).toContain('RESOLVED');
    expect(body).toContain('RESOLVED');
  });

  it('uses operator-rendered text instead of the built-in body', async () => {
    await deliverToOnCallChannel('email', emailConfig, { ...payload, renderedText: 'custom text' });
    const [, , body] = sendEmailAlert.mock.calls[0]!;
    expect(body).toContain('custom text');
    expect(body).not.toContain('disk at 97%');
  });

  it('returns true when at least one recipient accepted, false when all failed', async () => {
    sendEmailAlert.mockRejectedValueOnce(new Error('550 bounce')).mockResolvedValueOnce(undefined);
    expect(await deliverToOnCallChannel('email', emailConfig, payload)).toBe(true);

    sendEmailAlert.mockReset();
    sendEmailAlert.mockRejectedValue(new Error('down'));
    expect(await deliverToOnCallChannel('email', emailConfig, payload)).toBe(false);
  });

  it('fails loudly on an invalid email config instead of silently dropping', async () => {
    expect(await deliverToOnCallChannel('email', { smtpHost: 'x' }, payload)).toBe(false);
    expect(sendEmailAlert).not.toHaveBeenCalled();
    expect(loggerError).toHaveBeenCalled();
  });

  it('logs an error for an unknown channel type (#1160 guard)', async () => {
    expect(await deliverToOnCallChannel('carrier-pigeon', {}, payload)).toBe(false);
    expect(loggerError).toHaveBeenCalledWith(expect.stringContaining('carrier-pigeon'));
  });
});

describe('deep link + runbook in every driver payload (#1172)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    guardedFetch.mockResolvedValue({ ok: true });
    mockFetch.mockResolvedValue({ ok: true });
  });

  it('slack: buttons for dashboard and runbook', async () => {
    await sendSlackAlert('https://hooks.example.com/x', payload);
    const body = JSON.parse(guardedFetch.mock.calls[0]![1].body);
    const actions = body.blocks.find((b: any) => b.type === 'actions');
    expect(actions.elements.map((e: any) => e.url)).toEqual([payload.url, payload.runbookUrl]);
  });

  it('slack: no actions block when neither link is available', async () => {
    await sendSlackAlert('https://hooks.example.com/x', { ...payload, url: undefined, runbookUrl: undefined });
    const body = JSON.parse(guardedFetch.mock.calls[0]![1].body);
    expect(body.blocks.some((b: any) => b.type === 'actions')).toBe(false);
  });

  it('slack: a non-http runbook URL is never sent', async () => {
    await sendSlackAlert('https://hooks.example.com/x', { ...payload, runbookUrl: 'javascript:alert(1)' });
    const body = JSON.parse(guardedFetch.mock.calls[0]![1].body);
    const urls = body.blocks.flatMap((b: any) => (b.elements ?? []).map((e: any) => e.url));
    expect(urls).toEqual([payload.url]);
  });

  it('discord: embed url and a Runbook field', async () => {
    await sendDiscordAlert('https://hooks.example.com/x', payload);
    const embed = JSON.parse(guardedFetch.mock.calls[0]![1].body).embeds[0];
    expect(embed.url).toBe(payload.url);
    expect(embed.fields).toContainEqual(expect.objectContaining({ name: 'Runbook', value: payload.runbookUrl }));
  });

  it('pagerduty: links[] on trigger events', async () => {
    await sendPagerDutyAlert('rk', payload);
    const body = JSON.parse(mockFetch.mock.calls[0]![1].body);
    expect(body.links).toEqual([
      { href: payload.url, text: 'View in SkyNet' },
      { href: payload.runbookUrl, text: 'Runbook' },
    ]);
  });

  it('opsgenie: details.url and details.runbook_url', async () => {
    await sendOpsGenieAlert('key', payload);
    const body = JSON.parse(mockFetch.mock.calls[0]![1].body);
    expect(body.details).toEqual({ url: payload.url, runbook_url: payload.runbookUrl });
  });

  it('opsgenie: no details when no links', async () => {
    await sendOpsGenieAlert('key', { ...payload, url: undefined, runbookUrl: undefined });
    expect(JSON.parse(mockFetch.mock.calls[0]![1].body).details).toBeUndefined();
  });
});
