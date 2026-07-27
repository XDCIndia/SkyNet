import { describe, it, expect, beforeEach, vi } from 'vitest';
import { runEscalationSweep, loadEscalationPolicies } from '@/lib/alert-escalation';
import { mockQuery } from '@/lib/test-utils';

// Mock global fetch (delivery drivers)
const mockFetch = vi.fn();
global.fetch = mockFetch;

const criticalPolicy = {
  severity: 'critical',
  channel_types: ['pagerduty', 'opsgenie', 'slack'],
  escalate_after_minutes: 5,
  repeat_minutes: 15,
  max_escalations: 8,
};

const unackedCritical = {
  id: 42,
  node_id: '550e8400-e29b-41d4-a716-446655440000',
  node_name: 'xdc-node-01',
  severity: 'critical',
  title: 'Node offline: xdc-node-01',
  message: 'No heartbeat received for 5+ minutes',
  fingerprint: 'node_offline-550e8400',
  escalation_count: 0,
};

describe('Alert Escalation Engine (#497)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('re-notifies an unacknowledged critical past the escalation delay', async () => {
    // 1: policies, 2: unacked alerts, 3: channels, 4: mark escalated
    mockQuery
      .mockResolvedValueOnce({ rows: [criticalPolicy] })
      .mockResolvedValueOnce({ rows: [unackedCritical] })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'ch-1',
            name: 'oncall-pd',
            channel_type: 'pagerduty',
            config: { routingKey: 'rk-1' },
            min_severity: 'critical',
          },
          {
            id: 'ch-2',
            name: 'team-slack',
            channel_type: 'slack',
            config: { webhookUrl: 'https://hooks.slack.com/services/T/B/X' },
            min_severity: 'warning',
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });

    mockFetch.mockResolvedValue({ ok: true });

    const result = await runEscalationSweep();

    expect(result.alertsChecked).toBe(1);
    expect(result.alertsEscalated).toBe(1);
    expect(result.deliveries).toBe(2);
    expect(result.failures).toBe(0);

    // Alerts query is parameterized with the policy values
    const alertQuery = mockQuery.mock.calls[1];
    expect(alertQuery[0]).toContain("status = 'active'");
    expect(alertQuery[0]).toContain('acknowledged_at IS NULL');
    expect(alertQuery[1]).toEqual(['critical', 5, 15, 8]);

    // Both channels were contacted
    const urls = mockFetch.mock.calls.map((c) => c[0]);
    expect(urls).toContain('https://events.pagerduty.com/v2/enqueue');
    expect(urls).toContain('https://hooks.slack.com/services/T/B/X');

    // Alert was marked escalated (repeat-if-unacked bookkeeping)
    const update = mockQuery.mock.calls[3];
    expect(update[0]).toContain('escalation_count = escalation_count + 1');
    expect(update[1]).toEqual([42]);
  });

  it('does nothing when no unacked alerts are past the delay', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [criticalPolicy] })
      .mockResolvedValueOnce({ rows: [] }); // sweep query returns nothing

    const result = await runEscalationSweep();

    expect(result.alertsChecked).toBe(0);
    expect(result.alertsEscalated).toBe(0);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('falls back to the ALERTS.md critical-only policy when the table is missing', async () => {
    // Policies query blows up (42P01 pre-migration) → fallback policy
    mockQuery
      .mockRejectedValueOnce(new Error('relation "skynet.alert_escalations" does not exist'))
      .mockResolvedValueOnce({ rows: [unackedCritical] })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'ch-1',
            name: 'legacy-telegram',
            channel_type: 'telegram',
            config: { botToken: 'tok', chatId: '123' },
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });

    mockFetch.mockResolvedValue({ ok: true });

    const result = await runEscalationSweep();

    // Fallback policy is unrestricted by type → telegram re-notified
    expect(result.deliveries).toBe(1);
    expect(result.alertsEscalated).toBe(1);
    expect(mockFetch.mock.calls[0][0]).toContain('api.telegram.org');
    // Fallback: 5 min delay, 30 min repeat, cap 5
    expect(mockQuery.mock.calls[1][1]).toEqual(['critical', 5, 30, 5]);
  });

  it('routes by policy channel types and per-channel min_severity', async () => {
    const warningPolicy = {
      severity: 'warning',
      channel_types: ['slack'],
      escalate_after_minutes: 60,
      repeat_minutes: 240,
      max_escalations: 2,
    };
    const warningAlert = { ...unackedCritical, id: 7, severity: 'warning', title: 'Low peer count' };

    mockQuery
      .mockResolvedValueOnce({ rows: [warningPolicy] })
      .mockResolvedValueOnce({ rows: [warningAlert] })
      .mockResolvedValueOnce({
        rows: [
          // PagerDuty is off-policy for warnings — must not page
          { id: 'ch-1', name: 'pd', channel_type: 'pagerduty', config: { routingKey: 'rk' }, min_severity: 'info' },
          // min_severity=critical gates this slack channel out of a warning
          { id: 'ch-2', name: 'crit-slack', channel_type: 'slack', config: { webhookUrl: 'https://hooks.slack.com/a' }, min_severity: 'critical' },
          // Eligible
          { id: 'ch-3', name: 'warn-slack', channel_type: 'slack', config: { webhookUrl: 'https://hooks.slack.com/b' }, min_severity: 'warning' },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });

    mockFetch.mockResolvedValue({ ok: true });

    const result = await runEscalationSweep();

    expect(result.deliveries).toBe(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][0]).toBe('https://hooks.slack.com/b');
  });

  it('still marks the alert escalated when every delivery fails (repeat cadence, not hot-loop)', async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [criticalPolicy] })
      .mockResolvedValueOnce({ rows: [unackedCritical] })
      .mockResolvedValueOnce({
        rows: [
          { id: 'ch-1', name: 'broken-slack', channel_type: 'slack', config: { webhookUrl: 'https://hooks.slack.com/dead' }, min_severity: 'info' },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });

    mockFetch.mockResolvedValue({ ok: false, status: 500 });

    const result = await runEscalationSweep();

    expect(result.deliveries).toBe(0);
    expect(result.failures).toBe(1);
    expect(result.alertsEscalated).toBe(1);
    expect(mockQuery.mock.calls[3][0]).toContain('escalated_at = NOW()');
  });

  it('loadEscalationPolicies maps table rows and skips nothing', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [criticalPolicy] });

    const policies = await loadEscalationPolicies();

    expect(policies).toEqual([
      {
        severity: 'critical',
        channelTypes: ['pagerduty', 'opsgenie', 'slack'],
        escalateAfterMinutes: 5,
        repeatMinutes: 15,
        maxEscalations: 8,
      },
    ]);
  });

  it('routes oncall_schedule channels to the active rotation member (#637)', async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{ ...criticalPolicy, channel_types: ['oncall_schedule'] }],
      })
      .mockResolvedValueOnce({ rows: [unackedCritical] })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'ch-oc',
            name: 'primary-rotation',
            channel_type: 'oncall_schedule',
            config: { scheduleId: 7 },
            min_severity: 'info',
          },
        ],
      })
      // getCurrentOnCall(7): schedule, layers, overrides
      .mockResolvedValueOnce({
        rows: [{ id: 7, name: 'primary', description: null, time_zone: 'UTC', is_active: true }],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 1,
            schedule_id: 7,
            layer_index: 0,
            rotation_type: 'daily',
            participants: [
              { user: 'alice', contact: { type: 'slack', webhookUrl: 'https://hooks.slack.com/oncall' } },
            ],
            start_at: '2024-01-01T00:00:00.000Z',
            handoff_interval_days: 1,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] }); // mark escalated

    mockFetch.mockResolvedValue({ ok: true });

    const result = await runEscalationSweep();

    expect(result.alertsEscalated).toBe(1);
    expect(result.deliveries).toBe(1);
    expect(result.failures).toBe(0);
    // The alert went to the resolved member's contact target, not a static URL
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][0]).toBe('https://hooks.slack.com/oncall');
    const body = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(body.text).toContain('[ON-CALL alice]');
  });
});
