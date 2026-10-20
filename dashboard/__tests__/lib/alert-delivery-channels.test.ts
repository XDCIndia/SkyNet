/**
 * Alert delivery over saved channels: email/on-call routing (#1160), paused
 * channels skipped + health recorded (#1165), templates (#1166), links (#1172).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const ops = {
  listDeliverableChannels: vi.fn(),
  findTemplate: vi.fn(),
  getAlertRuleContext: vi.fn(),
};
vi.mock('@/lib/db/queries/alert-channel-ops', () => ({
  listDeliverableChannels: (...a: unknown[]) => ops.listDeliverableChannels(...a),
  findTemplate: (...a: unknown[]) => ops.findTemplate(...a),
  getAlertRuleContext: (...a: unknown[]) => ops.getAlertRuleContext(...a),
}));
const recordDelivery = vi.fn();
vi.mock('@/lib/channel-health', () => ({ recordDelivery: (...a: unknown[]) => recordDelivery(...a) }));
const deliverToOnCallChannel = vi.fn();
vi.mock('@/lib/alert-drivers', async (orig) => ({
  ...(await orig<typeof import('@/lib/alert-drivers')>()),
  deliverToOnCallChannel: (...a: unknown[]) => deliverToOnCallChannel(...a),
}));
vi.mock('@/lib/event-subscriptions', () => ({ publishEvent: vi.fn().mockResolvedValue({}) }));
vi.mock('@/lib/webhook-queue', () => ({
  enqueueWebhookDelivery: vi.fn().mockResolvedValue('d1'),
  processDeliveryById: vi.fn().mockResolvedValue('delivered'),
  signWebhookPayload: vi.fn(),
  WEBHOOK_SIGNATURE_HEADER: 'X-SkyNet-Signature',
}));
import { enqueueWebhookDelivery } from '@/lib/webhook-queue';

import { deliverAlert, deliverResolution } from '@/lib/alert-delivery';

const mockFetch = vi.fn();
global.fetch = mockFetch;

const incident = {
  id: 7,
  node_id: 'n1',
  type: 'disk_usage',
  severity: 'critical' as const,
  title: 'Disk full',
  description: 'disk at 97%',
  detected_at: new Date().toISOString(),
  status: 'active',
};
const node = { id: 'n1', name: 'xdc-node-01' };

const emailRow = {
  id: 'c-email',
  channel_type: 'email',
  config: { smtpHost: 'h', toAddresses: ['a@example.com'] },
  min_severity: null,
};
const tgRow = {
  id: 'c-tg',
  channel_type: 'telegram',
  config: { botToken: 'tok', chatId: '1' },
  min_severity: null,
};

describe('alert delivery over saved channels', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    ops.findTemplate.mockResolvedValue(null);
    ops.getAlertRuleContext.mockResolvedValue({
      rule_id: 3,
      runbook_url: null,
      threshold_value: '90',
      condition_type: 'disk_usage',
    });
    deliverToOnCallChannel.mockResolvedValue(true);
    mockFetch.mockResolvedValue({ ok: true });
    delete process.env.DASHBOARD_URL;
    delete process.env.NEXT_PUBLIC_APP_URL;
  });
  afterEach(() => {
    delete process.env.DASHBOARD_URL;
    delete process.env.NEXT_PUBLIC_APP_URL;
  });

  it('routes an email channel through the email driver for firing alerts and records health', async () => {
    ops.listDeliverableChannels.mockResolvedValue([emailRow]);
    process.env.DASHBOARD_URL = 'https://sky.example.com';

    const res = await deliverAlert(incident, node);

    expect(res).toMatchObject({ channelsAttempted: 1, channelsSucceeded: 1 });
    expect(deliverToOnCallChannel).toHaveBeenCalledWith(
      'email',
      emailRow.config,
      expect.objectContaining({
        status: 'active',
        url: 'https://sky.example.com/nodes/n1',
        runbookUrl: expect.stringContaining('#5-disk-full'),
      })
    );
    expect(recordDelivery).toHaveBeenCalledWith('alert_channels', 'c-email', true, expect.any(String));
  });

  it('delivers resolved alerts with status=resolved', async () => {
    ops.listDeliverableChannels.mockResolvedValue([emailRow]);
    await deliverResolution({ ...incident, status: 'resolved' }, node, 'recovered');
    expect(deliverToOnCallChannel).toHaveBeenCalledWith(
      'email',
      emailRow.config,
      expect.objectContaining({ status: 'resolved', message: 'recovered' })
    );
  });

  it('a failed delivery is reported and counted against channel health', async () => {
    ops.listDeliverableChannels.mockResolvedValue([emailRow]);
    deliverToOnCallChannel.mockResolvedValue(false);
    const res = await deliverAlert(incident, node);
    expect(res.channelsSucceeded).toBe(0);
    expect(recordDelivery).toHaveBeenCalledWith('alert_channels', 'c-email', false, 'delivery failed');
  });

  it('honours channel min_severity', async () => {
    ops.listDeliverableChannels.mockResolvedValue([{ ...emailRow, min_severity: 'critical' }]);
    const res = await deliverAlert({ ...incident, severity: 'warning' }, node);
    expect(res.channelsAttempted).toBe(0);
    expect(deliverToOnCallChannel).not.toHaveBeenCalled();
  });

  it('uses the operator template (firing vs resolved) with channel-appropriate escaping', async () => {
    ops.listDeliverableChannels.mockResolvedValue([tgRow]);
    ops.findTemplate.mockResolvedValue({
      channel_id: 'c-tg',
      rule_id: null,
      firing_body: '<b>{severity}</b> {node} {value}/{threshold}',
      resolved_body: 'OK {node}',
    });
    const hostile = { ...node, name: '<script>x</script>' };

    await deliverAlert(incident, hostile);
    const firingText = JSON.parse(mockFetch.mock.calls[0]![1].body).text;
    expect(firingText).toBe('<b>critical</b> &lt;script&gt;x&lt;/script&gt; disk at 97%/90');
    expect(ops.findTemplate).toHaveBeenCalledWith('c-tg', 3); // rule id lets a rule override win

    await deliverResolution({ ...incident, status: 'resolved' }, node);
    expect(JSON.parse(mockFetch.mock.calls[1]![1].body).text).toBe('OK xdc-node-01');
  });

  it('keeps the built-in text when no template exists, and falls back when the lookup throws', async () => {
    ops.listDeliverableChannels.mockResolvedValue([tgRow]);
    await deliverAlert(incident, node);
    expect(JSON.parse(mockFetch.mock.calls[0]![1].body).text).toContain('CRITICAL');

    ops.findTemplate.mockRejectedValue(new Error('db down'));
    await deliverAlert(incident, node);
    expect(JSON.parse(mockFetch.mock.calls[1]![1].body).text).toContain('CRITICAL');
  });

  it('telegram: no hard-coded host - dashboard link only when a public base URL exists', async () => {
    ops.listDeliverableChannels.mockResolvedValue([tgRow]);
    await deliverAlert(incident, node);
    const without = JSON.parse(mockFetch.mock.calls[0]![1].body).text as string;
    expect(without).not.toContain('View Dashboard');
    expect(without).not.toContain('openscan.ai');
    expect(without).toContain('Runbook'); // default for disk_usage

    process.env.DASHBOARD_URL = 'https://sky.example.com';
    await deliverAlert(incident, node);
    expect(JSON.parse(mockFetch.mock.calls[1]![1].body).text).toContain('https://sky.example.com/nodes/n1');
  });

  it('a rule runbook_url overrides the default', async () => {
    ops.listDeliverableChannels.mockResolvedValue([emailRow]);
    ops.getAlertRuleContext.mockResolvedValue({
      rule_id: 3,
      runbook_url: 'https://wiki.example/disk',
      threshold_value: '90',
      condition_type: 'disk_usage',
    });
    await deliverAlert(incident, node);
    expect(deliverToOnCallChannel.mock.calls[0]![2].runbookUrl).toBe('https://wiki.example/disk');
  });

  it('webhook payload carries url and runbook_url; delivery goes through the durable queue', async () => {
    ops.listDeliverableChannels.mockResolvedValue([
      { id: 'c-wh', channel_type: 'webhook', config: { url: 'https://hook.example.com/x' }, min_severity: null },
    ]);
    process.env.DASHBOARD_URL = 'https://sky.example.com';
    await deliverAlert(incident, node);
    const arg = vi.mocked(enqueueWebhookDelivery).mock.calls[0]![0];
    expect(arg.payload).toMatchObject({
      url: 'https://sky.example.com/nodes/n1',
      runbook_url: expect.stringContaining('#5-disk-full'),
    });
    // the queue records the final outcome itself, so the caller must not double-count
    expect(recordDelivery).not.toHaveBeenCalled();
  });
});
