/**
 * #1002 — GET /api/v1/alerts/history returned a real HTTP 500 in production:
 * the route selected `ah.channel_id` (plus severity, title, status, fired_at,
 * acknowledged_at, resolved_at, acknowledged_by, metadata) from
 * `skynet.alert_history`. None of those columns exist there — migration 002
 * gives that table exactly (id, rule_id, node_id, incident_id,
 * channels_notified text[], message, sent_at); it's a narrow
 * notification-delivery log (see lib/alert-delivery.ts's logAlertHistory(),
 * its only writer), not a record of alert severity/title/status/timing.
 *
 * No unit test existed for this route at all before this file (checked:
 * nothing under __tests__ references 'alerts/history') — this bug shipped
 * with zero coverage of any kind, mocked or otherwise, which is why it
 * reached production undetected.
 *
 * The fix repoints the route at `skynet.alerts` (migration 006 + 223), the
 * table that actually carries severity/title/status/triggered_at/
 * acknowledged_at/resolved_at/acknowledged_by — the same table GET
 * /api/v1/alerts/active already reads. channelId/channelName/channelType are
 * dropped: app/alerts/page.tsx's AlertHistory interface declares them but
 * never renders them (checked both the list and timeline views), and no
 * table in this schema attributes a channel to a single alert row 1:1
 * (skynet.alert_deliveries does not exist; skynet.alerts/skynet.notifications
 * carry no channel_id).
 *
 * This file runs the real route handler against the shared, head-migrated
 * database every other *.integration.test.ts file in this tier uses (see
 * setup/global-setup.ts) — real SQL against the real schema, not a mock.
 */

import { describe, it, expect } from 'vitest';
import { GET as alertsHistoryGet } from '@/app/api/v1/alerts/history/route';
import { query } from '@/lib/db';
import { jsonRequest } from '../setup/request';

function uniqueTitle(label: string): string {
  return `itest-1002-${label}-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
}

async function insertAlert(overrides: {
  title: string;
  severity?: 'critical' | 'warning' | 'info';
  status?: 'active' | 'acknowledged' | 'resolved';
  nodeName?: string | null;
  acknowledgedAt?: string | null;
  acknowledgedBy?: string | null;
  resolvedAt?: string | null;
}): Promise<number> {
  const {
    title,
    severity = 'warning',
    status = 'active',
    nodeName = null,
    acknowledgedAt = null,
    acknowledgedBy = null,
    resolvedAt = null,
  } = overrides;

  const row = await query<{ id: number }>(
    `INSERT INTO skynet.alerts
       (title, message, severity, status, node_name, acknowledged_at, acknowledged_by, resolved_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id`,
    [title, `message for ${title}`, severity, status, nodeName, acknowledgedAt, acknowledgedBy, resolvedAt]
  );
  return row.rows[0]!.id;
}

async function getHistory(qs = ''): Promise<{ status: number; body: any }> {
  const req = jsonRequest('GET', `http://localhost/api/v1/alerts/history${qs}`);
  const res = await alertsHistoryGet(req);
  const body = await res.json();
  return { status: res.status, body };
}

describe('GET /api/v1/alerts/history against a real, head-migrated schema (#1002)', () => {
  it('returns 200 (not the pre-fix 500) against the real skynet.alerts table', async () => {
    const title = uniqueTitle('basic');
    await insertAlert({ title });

    const { status, body } = await getHistory(`?limit=100`);

    expect(status).toBe(200);
    expect(body.success).toBe(true);
    const row = body.data.find((r: any) => r.title === title);
    expect(row).toBeDefined();
  });

  it('maps fields from skynet.alerts and translates status active -> firing', async () => {
    const title = uniqueTitle('mapped');
    await insertAlert({
      title,
      severity: 'critical',
      status: 'active',
      nodeName: 'itest-node-1002',
    });

    const { status, body } = await getHistory(`?limit=100`);
    expect(status).toBe(200);

    const row = body.data.find((r: any) => r.title === title);
    expect(row).toBeDefined();
    // The DB stores 'active' (migration 223's CHECK constraint never allows
    // 'firing') — the route must translate it to the public 'firing' value
    // app/alerts/page.tsx's StatusBadge/AlertHistory type expect.
    expect(row.status).toBe('firing');
    expect(row.severity).toBe('critical');
    expect(row.nodeName).toBe('itest-node-1002');
    // firedAt must be populated (aliased from triggered_at) — the old,
    // broken query aliased a nonexistent ah.fired_at.
    expect(row.firedAt).toBeTruthy();
    // No channel fields — dropped as unsupported by any table, and unused by
    // the UI (see file header).
    expect(row.channelId).toBeUndefined();
    expect(row.channelName).toBeUndefined();
    expect(row.channelType).toBeUndefined();
  });

  it('the status filter accepts the public "firing" value and matches DB rows stored as active', async () => {
    const firingTitle = uniqueTitle('firing-filter');
    const resolvedTitle = uniqueTitle('resolved-filter');
    await insertAlert({ title: firingTitle, status: 'active' });
    await insertAlert({ title: resolvedTitle, status: 'resolved', resolvedAt: new Date().toISOString() });

    const { status, body } = await getHistory(`?status=firing&limit=100`);
    expect(status).toBe(200);

    const titles = body.data.map((r: any) => r.title);
    expect(titles).toContain(firingTitle);
    expect(titles).not.toContain(resolvedTitle);
  });

  it('acknowledged/resolved timestamps and actor round-trip', async () => {
    const title = uniqueTitle('ack-resolved');
    const ackAt = new Date(Date.now() - 60_000).toISOString();
    await insertAlert({
      title,
      status: 'acknowledged',
      acknowledgedAt: ackAt,
      acknowledgedBy: 'itest-operator',
    });

    const { status, body } = await getHistory(`?limit=100`);
    expect(status).toBe(200);

    const row = body.data.find((r: any) => r.title === title);
    expect(row).toBeDefined();
    expect(row.status).toBe('acknowledged');
    expect(row.acknowledgedBy).toBe('itest-operator');
    expect(row.acknowledgedAt).toBeTruthy();
  });
});
