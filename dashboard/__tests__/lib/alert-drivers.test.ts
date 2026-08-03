import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  sendSlackAlert,
  sendDiscordAlert,
  sendPagerDutyAlert,
  sendOpsGenieAlert,
  deliverToOnCallChannel,
  meetsMinSeverity,
} from '@/lib/alert-drivers';

// Mock global fetch
const mockFetch = vi.fn();
global.fetch = mockFetch;

const basePayload = {
  severity: 'critical' as const,
  title: 'Node offline',
  message: 'No heartbeat received for 5+ minutes',
  nodeName: 'xdc-node-01',
  nodeId: '550e8400-e29b-41d4-a716-446655440000',
  fingerprint: 'fp-abc123',
  status: 'active',
};

describe('Alert Drivers (#497)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('meetsMinSeverity', () => {
    it('gates channels by severity rank', () => {
      expect(meetsMinSeverity('critical', 'info')).toBe(true);
      expect(meetsMinSeverity('critical', 'critical')).toBe(true);
      expect(meetsMinSeverity('warning', 'critical')).toBe(false);
      expect(meetsMinSeverity('info', 'warning')).toBe(false);
      expect(meetsMinSeverity('warning', 'warning')).toBe(true);
      // Missing/unknown min_severity defaults to info (deliver everything)
      expect(meetsMinSeverity('info', undefined)).toBe(true);
      expect(meetsMinSeverity('info', null)).toBe(true);
    });
  });

  // #965: sendSlackAlert/sendDiscordAlert now route through guardedFetch,
  // which re-resolves the hostname at fetch time. Using IP literals here
  // (rather than the real hooks.slack.com / discord.com hosts) keeps these
  // tests from ever attempting a real DNS lookup — resolveTimeHostError()
  // short-circuits on IP literals without touching the network. See
  // alert-drivers-ssrf.test.ts for the guard-specific coverage.
  const SLACK_URL = 'https://65.21.71.4/services/T/B/X';
  const DISCORD_URL = 'https://65.21.71.4/api/webhooks/1/abc';

  describe('sendSlackAlert', () => {
    it('posts a Block Kit payload to the webhook with a timeout signal', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true });

      const ok = await sendSlackAlert(SLACK_URL, basePayload);

      expect(ok).toBe(true);
      const [url, opts] = mockFetch.mock.calls[0];
      expect(url).toBe(SLACK_URL);
      expect(opts.signal).toBeInstanceOf(AbortSignal);
      const body = JSON.parse(opts.body);
      expect(body.blocks[0].type).toBe('section');
      expect(body.blocks[0].text.text).toContain('CRITICAL');
      expect(body.blocks[0].text.text).toContain('Node offline');
      expect(body.blocks[0].text.text).toContain('xdc-node-01');
    });

    it('escapes hostile node-reported strings for mrkdwn', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true });

      await sendSlackAlert(SLACK_URL, {
        ...basePayload,
        nodeName: '<script>alert(1)</script>',
      });

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.blocks[0].text.text).not.toContain('<script>');
      expect(body.blocks[0].text.text).toContain('&lt;script&gt;');
    });

    it('returns false on non-OK response and on network failure', async () => {
      mockFetch.mockResolvedValueOnce({ ok: false, status: 500 });
      expect(await sendSlackAlert(SLACK_URL, basePayload)).toBe(false);

      mockFetch.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      expect(await sendSlackAlert(SLACK_URL, basePayload)).toBe(false);
    });
  });

  describe('sendDiscordAlert', () => {
    it('posts an embed with severity color', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, status: 204 });

      const ok = await sendDiscordAlert(DISCORD_URL, basePayload);

      expect(ok).toBe(true);
      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.embeds[0].title).toBe('Node offline');
      expect(body.embeds[0].color).toBe(0xef4444);
      expect(body.embeds[0].fields[0].value).toBe('xdc-node-01');
    });

    it('neutralizes @everyone mass-mentions in untrusted text', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true });

      await sendDiscordAlert(DISCORD_URL, {
        ...basePayload,
        message: 'ping @everyone now @here',
      });

      const raw = mockFetch.mock.calls[0][1].body;
      expect(raw).not.toContain('@everyone');
      expect(raw).not.toContain('@here');
      expect(raw).toContain('everyone'); // zero-width-space neutralized
    });
  });

  describe('sendPagerDutyAlert', () => {
    it('sends an Events API v2 trigger with fingerprint as dedup_key', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, status: 202 });

      const ok = await sendPagerDutyAlert('routing-key-1', basePayload);

      expect(ok).toBe(true);
      const [url, opts] = mockFetch.mock.calls[0];
      expect(url).toBe('https://events.pagerduty.com/v2/enqueue');
      expect(opts.signal).toBeInstanceOf(AbortSignal);
      const body = JSON.parse(opts.body);
      expect(body.routing_key).toBe('routing-key-1');
      expect(body.event_action).toBe('trigger');
      expect(body.dedup_key).toBe('fp-abc123');
      expect(body.payload.severity).toBe('critical');
      expect(body.payload.summary).toContain('xdc-node-01');
    });

    it('sends a resolve action for resolved alerts', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true });

      await sendPagerDutyAlert('routing-key-1', { ...basePayload, status: 'resolved' });

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.event_action).toBe('resolve');
      expect(body.payload).toBeUndefined();
    });

    it('falls back to title:nodeId dedup key without a fingerprint', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true });

      await sendPagerDutyAlert('routing-key-1', { ...basePayload, fingerprint: undefined });

      const body = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(body.dedup_key).toBe(`Node offline:${basePayload.nodeId}`);
    });
  });

  describe('sendOpsGenieAlert', () => {
    it('posts to the v2 alerts API with GenieKey auth and priority mapping', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true, status: 202 });

      const ok = await sendOpsGenieAlert('genie-key-1', basePayload);

      expect(ok).toBe(true);
      const [url, opts] = mockFetch.mock.calls[0];
      expect(url).toBe('https://api.opsgenie.com/v2/alerts');
      expect(opts.headers.Authorization).toBe('GenieKey genie-key-1');
      expect(opts.signal).toBeInstanceOf(AbortSignal);
      const body = JSON.parse(opts.body);
      expect(body.message).toBe('Node offline');
      expect(body.priority).toBe('P1');
      expect(body.alias).toBe('fp-abc123');
      expect(body.entity).toBe('xdc-node-01');
    });

    it('uses the EU host for region=eu and P3 for warnings', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true });

      await sendOpsGenieAlert('genie-key-1', { ...basePayload, severity: 'warning' }, 'eu');

      const [url, opts] = mockFetch.mock.calls[0];
      expect(url).toBe('https://api.eu.opsgenie.com/v2/alerts');
      expect(JSON.parse(opts.body).priority).toBe('P3');
    });
  });

  describe('deliverToOnCallChannel', () => {
    it('dispatches by channel type and tolerates snake_case config keys', async () => {
      mockFetch.mockResolvedValueOnce({ ok: true });

      const ok = await deliverToOnCallChannel(
        'slack',
        { webhook_url: SLACK_URL },
        basePayload
      );

      expect(ok).toBe(true);
      expect(mockFetch.mock.calls[0][0]).toBe(SLACK_URL);
    });

    it('returns false for missing config or unknown types without throwing', async () => {
      expect(await deliverToOnCallChannel('pagerduty', {}, basePayload)).toBe(false);
      expect(await deliverToOnCallChannel('carrier-pigeon', {}, basePayload)).toBe(false);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });
});
