/** SQL contracts for #1165 / #1166 / #1172 (mocked DB, no real connection). */
import { describe, it, expect, beforeEach } from 'vitest';
import { mockQuery } from '@/lib/test-utils';
import {
  bumpDeliveryFailure,
  findTemplate,
  getAlertRuleContext,
  listDeliverableChannels,
  resetDeliveryHealth,
} from '@/lib/db/queries/alert-channel-ops';

describe('alert-channel-ops queries', () => {
  beforeEach(() => mockQuery.mockReset());

  it('delivery skips paused channels in SQL', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ id: 'c1', channel_type: 'email', config: {}, min_severity: 'info' }] });
    await listDeliverableChannels();
    expect(mockQuery.mock.calls[0]![0]).toContain('paused_at IS NULL');
  });

  it('falls back to the pre-migration column list instead of losing every channel', async () => {
    mockQuery
      .mockRejectedValueOnce(new Error('column "paused_at" does not exist'))
      .mockResolvedValueOnce({ rows: [{ id: 'c1', channel_type: 'telegram', config: {} }] });
    const rows = await listDeliverableChannels();
    expect(rows).toEqual([{ id: 'c1', channel_type: 'telegram', config: {}, min_severity: null }]);
    expect(mockQuery.mock.calls[1]![0]).not.toContain('paused_at');
  });

  it('does not swallow unrelated database errors', async () => {
    mockQuery.mockRejectedValueOnce(new Error('connection refused'));
    await expect(listDeliverableChannels()).rejects.toThrow('connection refused');
  });

  it('failure bump pauses at the threshold and only touches un-paused rows', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{ consecutive_failures: 10, paused_at: new Date(), name: 'ops' }],
    });
    const out = await bumpDeliveryFailure('alert_channels', 'c1', 'HTTP 502', 10);
    expect(out).toEqual({ consecutiveFailures: 10, newlyPaused: true, name: 'ops' });
    const [sql, params] = mockQuery.mock.calls[0]!;
    expect(sql).toContain('WHERE id = $1 AND paused_at IS NULL');
    expect(sql).toContain('consecutive_failures + 1 >= $3');
    expect(params).toEqual(['c1', 'HTTP 502', 10]);
  });

  it('below the threshold the row is not reported as newly paused', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ consecutive_failures: 3, paused_at: null, name: 'ops' }] });
    expect((await bumpDeliveryFailure('event_subscriptions', 's1', 'x', 10))?.newlyPaused).toBe(false);
    expect(mockQuery.mock.calls[0]![0]).toContain('skynet.event_subscriptions');
  });

  it('an already-paused row yields null (no second notice)', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    expect(await bumpDeliveryFailure('alert_channels', 'c1', 'x', 10)).toBeNull();
  });

  it('success resets the counter', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await resetDeliveryHealth('alert_channels', 'c1');
    expect(mockQuery.mock.calls[0]![0]).toContain('consecutive_failures = 0');
  });

  it('template lookup prefers the rule override and tolerates a missing table', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await findTemplate('c1', 5);
    expect(mockQuery.mock.calls[0]![0]).toContain('ORDER BY rule_id NULLS LAST');

    mockQuery.mockRejectedValueOnce(new Error('relation "skynet.alert_templates" does not exist'));
    expect(await findTemplate('c1', null)).toBeNull();
  });

  it('rule context only matches an alert of the same type and node, and tolerates a missing runbook_url column', async () => {
    mockQuery
      .mockRejectedValueOnce(new Error('column r.runbook_url does not exist'))
      .mockResolvedValueOnce({ rows: [{ rule_id: 3, runbook_url: null, threshold_value: '90', condition_type: 'disk_usage' }] });
    const ctx = await getAlertRuleContext(7, 'disk_usage', 'n1');
    expect(ctx?.rule_id).toBe(3);
    const [sql, params] = mockQuery.mock.calls[1]!;
    expect(sql).toContain('a.rule_type = $2');
    expect(params).toEqual([7, 'disk_usage', 'n1']);
  });
});
