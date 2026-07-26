import { describe, it, expect } from 'vitest';
import {
  isBroadcastActive,
  selectActiveBroadcasts,
  escapeHtml,
  BroadcastPayloadSchema,
  type Broadcast,
} from '@/lib/broadcasts';

const NOW = new Date('2026-07-26T12:00:00Z');

function makeBroadcast(overrides: Partial<Broadcast> = {}): Broadcast {
  return {
    id: 1,
    title: 'Upgrade to XDC v2.6.8',
    body: 'Mandatory security patch before epoch N',
    severity: 'info',
    link: null,
    starts_at: '2026-07-26T00:00:00Z',
    ends_at: null,
    created_by: 'admin',
    created_at: '2026-07-25T00:00:00Z',
    ...overrides,
  };
}

describe('isBroadcastActive — visibility window (#499)', () => {
  it('is active inside the window with no end', () => {
    expect(isBroadcastActive(makeBroadcast(), NOW)).toBe(true);
  });

  it('is inactive before starts_at (scheduled announcement)', () => {
    const b = makeBroadcast({ starts_at: '2026-07-27T00:00:00Z' });
    expect(isBroadcastActive(b, NOW)).toBe(false);
  });

  it('is active exactly at starts_at (inclusive lower bound)', () => {
    const b = makeBroadcast({ starts_at: NOW.toISOString() });
    expect(isBroadcastActive(b, NOW)).toBe(true);
  });

  it('is active before ends_at', () => {
    const b = makeBroadcast({ ends_at: '2026-07-26T13:00:00Z' });
    expect(isBroadcastActive(b, NOW)).toBe(true);
  });

  it('is inactive exactly at ends_at (exclusive upper bound)', () => {
    const b = makeBroadcast({ ends_at: NOW.toISOString() });
    expect(isBroadcastActive(b, NOW)).toBe(false);
  });

  it('is inactive after ends_at (expired announcement)', () => {
    const b = makeBroadcast({ ends_at: '2026-07-26T11:00:00Z' });
    expect(isBroadcastActive(b, NOW)).toBe(false);
  });

  it('accepts Date objects as well as ISO strings', () => {
    const b = makeBroadcast({
      starts_at: new Date('2026-07-26T00:00:00Z'),
      ends_at: new Date('2026-07-27T00:00:00Z'),
    });
    expect(isBroadcastActive(b, NOW)).toBe(true);
  });

  it('treats unparseable timestamps as inactive', () => {
    expect(isBroadcastActive(makeBroadcast({ starts_at: 'not-a-date' }), NOW)).toBe(false);
    expect(isBroadcastActive(makeBroadcast({ ends_at: 'not-a-date' }), NOW)).toBe(false);
  });

  it('defaults now to the current time', () => {
    const b = makeBroadcast({ starts_at: new Date(Date.now() - 60_000).toISOString() });
    expect(isBroadcastActive(b)).toBe(true);
  });
});

describe('selectActiveBroadcasts (#499)', () => {
  it('drops inactive broadcasts and sorts critical first, then newest', () => {
    const expiredCritical = makeBroadcast({
      id: 1,
      severity: 'critical',
      ends_at: '2026-07-26T11:00:00Z',
    });
    const scheduledCritical = makeBroadcast({
      id: 2,
      severity: 'critical',
      starts_at: '2026-07-27T00:00:00Z',
    });
    const oldInfo = makeBroadcast({ id: 3, severity: 'info', created_at: '2026-07-20T00:00:00Z' });
    const newInfo = makeBroadcast({ id: 4, severity: 'info', created_at: '2026-07-25T00:00:00Z' });
    const warning = makeBroadcast({ id: 5, severity: 'warning' });
    const critical = makeBroadcast({ id: 6, severity: 'critical' });

    const result = selectActiveBroadcasts(
      [expiredCritical, scheduledCritical, oldInfo, newInfo, warning, critical],
      NOW
    );

    expect(result.map((b) => b.id)).toEqual([6, 5, 4, 3]);
  });
});

describe('escapeHtml (#499)', () => {
  it('escapes HTML metacharacters for Telegram parse_mode=HTML', () => {
    expect(escapeHtml('<b>Tom & Jerry</b>')).toBe('&lt;b&gt;Tom &amp; Jerry&lt;/b&gt;');
  });

  it('leaves plain text untouched', () => {
    expect(escapeHtml('Upgrade to v2.6.8')).toBe('Upgrade to v2.6.8');
  });
});

describe('BroadcastPayloadSchema (#499)', () => {
  it('accepts a minimal payload and defaults severity to info', () => {
    const parsed = BroadcastPayloadSchema.parse({ title: 't', body: 'b' });
    expect(parsed.severity).toBe('info');
  });

  it('rejects empty title/body and bad severity', () => {
    expect(BroadcastPayloadSchema.safeParse({ title: '', body: 'b' }).success).toBe(false);
    expect(BroadcastPayloadSchema.safeParse({ title: 't', body: '' }).success).toBe(false);
    expect(
      BroadcastPayloadSchema.safeParse({ title: 't', body: 'b', severity: 'urgent' }).success
    ).toBe(false);
  });

  it('coerces ISO strings to dates and allows null endsAt', () => {
    const parsed = BroadcastPayloadSchema.parse({
      title: 't',
      body: 'b',
      startsAt: '2026-07-26T00:00:00Z',
      endsAt: null,
    });
    expect(parsed.startsAt).toBeInstanceOf(Date);
    expect(parsed.endsAt).toBeNull();
  });

  it('rejects over-long titles and non-URL links', () => {
    expect(
      BroadcastPayloadSchema.safeParse({ title: 'x'.repeat(201), body: 'b' }).success
    ).toBe(false);
    expect(
      BroadcastPayloadSchema.safeParse({ title: 't', body: 'b', link: 'not a url' }).success
    ).toBe(false);
  });
});
