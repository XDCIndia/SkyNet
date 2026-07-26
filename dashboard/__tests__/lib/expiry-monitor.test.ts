import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  checkExpiryMonitors,
  daysUntilExpiry,
  severityForDaysLeft,
  parseRdapExpiry,
  lookupDomainExpiry,
  alertRuleType,
  EXPIRY_ALERT_THRESHOLDS_DAYS,
  type ExpiryMonitorRow,
} from '@/lib/expiry-monitor';

const NOW = new Date('2026-07-26T00:00:00Z');

function inDays(days: number): string {
  return new Date(NOW.getTime() + days * 86_400_000).toISOString();
}

function monitorRow(overrides: Partial<ExpiryMonitorRow> = {}): ExpiryMonitorRow {
  return {
    id: 1,
    kind: 'tls',
    target: 'rpc.xdc.org',
    port: 443,
    label: 'Mainnet RPC',
    chain_id: 50,
    is_active: true,
    expires_at: null,
    issuer: null,
    subject: null,
    last_checked_at: null,
    last_error: null,
    consecutive_failures: 0,
    created_at: '2026-07-01T00:00:00Z',
    updated_at: '2026-07-01T00:00:00Z',
    ...overrides,
  };
}

interface MockCtx {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  queryFn: any;
  alertInserts: unknown[][];
  alertDedupSelects: string[];
  monitorUpdates: unknown[][];
  alertResolves: unknown[][];
}

function makeCtx(rows: ExpiryMonitorRow[], opts: { activeAlertFingerprints?: string[] } = {}): MockCtx {
  const alertInserts: unknown[][] = [];
  const alertDedupSelects: string[] = [];
  const monitorUpdates: unknown[][] = [];
  const alertResolves: unknown[][] = [];

  const queryFn = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM skynet.expiry_monitors')) {
      return { rows, rowCount: rows.length };
    }
    if (sql.includes('SELECT id FROM skynet.alerts')) {
      const fingerprint = String(params[0]);
      alertDedupSelects.push(fingerprint);
      const active = (opts.activeAlertFingerprints ?? []).includes(fingerprint);
      return { rows: active ? [{ id: 7 }] : [], rowCount: active ? 1 : 0 };
    }
    if (sql.includes('INSERT INTO skynet.alerts')) {
      alertInserts.push(params);
      return { rows: [{ id: 100 + alertInserts.length }], rowCount: 1 };
    }
    if (sql.includes('UPDATE skynet.alerts')) {
      alertResolves.push(params);
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes('UPDATE skynet.expiry_monitors')) {
      monitorUpdates.push(params);
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });

  return { queryFn, alertInserts, alertDedupSelects, monitorUpdates, alertResolves };
}

// ─────────────────────────────────────────────────────────────
// Pure helpers
// ─────────────────────────────────────────────────────────────

describe('daysUntilExpiry', () => {
  it('returns whole days until expiry', () => {
    expect(daysUntilExpiry(inDays(30), NOW)).toBe(30);
    expect(daysUntilExpiry(inDays(7), NOW)).toBe(7);
  });

  it('is negative once expired', () => {
    expect(daysUntilExpiry(inDays(-3), NOW)).toBe(-3);
  });
});

describe('severityForDaysLeft (#725 thresholds 30/14/7)', () => {
  it('maps the documented buckets', () => {
    expect(EXPIRY_ALERT_THRESHOLDS_DAYS).toEqual([30, 14, 7]);
    expect(severityForDaysLeft(30)).toBe('info');
    expect(severityForDaysLeft(29)).toBe('info');
    expect(severityForDaysLeft(14)).toBe('warning');
    expect(severityForDaysLeft(8)).toBe('warning');
    expect(severityForDaysLeft(7)).toBe('critical');
    expect(severityForDaysLeft(0)).toBe('critical');
    expect(severityForDaysLeft(-1)).toBe('critical');
  });

  it('returns null outside every threshold', () => {
    expect(severityForDaysLeft(31)).toBeNull();
    expect(severityForDaysLeft(365)).toBeNull();
  });
});

describe('alertRuleType', () => {
  it('distinguishes cert and domain alerts', () => {
    expect(alertRuleType('tls')).toBe('cert_expiry');
    expect(alertRuleType('domain')).toBe('domain_expiry');
  });
});

describe('parseRdapExpiry', () => {
  it('extracts the expiration event (RFC 9083)', () => {
    const rdap = {
      objectClassName: 'domain',
      events: [
        { eventAction: 'registration', eventDate: '2015-01-26T19:24:57Z' },
        { eventAction: 'expiration', eventDate: '2027-01-26T19:24:57Z' },
        { eventAction: 'last changed', eventDate: '2025-12-01T00:00:00Z' },
      ],
    };
    expect(parseRdapExpiry(rdap)).toBe('2027-01-26T19:24:57.000Z');
  });

  it('matches eventAction case-insensitively', () => {
    expect(
      parseRdapExpiry({ events: [{ eventAction: 'Expiration', eventDate: '2028-05-01T00:00:00Z' }] })
    ).toBe('2028-05-01T00:00:00.000Z');
  });

  it('returns null when there is no parseable expiration event', () => {
    expect(parseRdapExpiry({ events: [] })).toBeNull();
    expect(parseRdapExpiry({})).toBeNull();
    expect(parseRdapExpiry(null)).toBeNull();
    expect(parseRdapExpiry({ events: [{ eventAction: 'expiration', eventDate: 'not-a-date' }] })).toBeNull();
  });
});

describe('lookupDomainExpiry', () => {
  const rdapOk = {
    events: [{ eventAction: 'expiration', eventDate: '2027-01-26T19:24:57Z' }],
  };

  it('queries rdap.org and returns the expiry', async () => {
    const fetchImpl = vi.fn(async (_url: unknown) => new Response(JSON.stringify(rdapOk), { status: 200 }));
    const expiry = await lookupDomainExpiry('xdc.org', fetchImpl as unknown as typeof fetch);
    expect(expiry).toBe('2027-01-26T19:24:57.000Z');
    expect(fetchImpl.mock.calls[0]![0]).toBe('https://rdap.org/domain/xdc.org');
  });

  it('throws a descriptive error on 404', async () => {
    const fetchImpl = vi.fn(async () => new Response('not found', { status: 404 }));
    await expect(
      lookupDomainExpiry('nope.invalid', fetchImpl as unknown as typeof fetch)
    ).rejects.toThrow(/not found/);
  });

  it('throws when the response carries no expiration event', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ events: [] }), { status: 200 }));
    await expect(
      lookupDomainExpiry('xdc.org', fetchImpl as unknown as typeof fetch)
    ).rejects.toThrow(/no expiration event/);
  });
});

// ─────────────────────────────────────────────────────────────
// Check cycle
// ─────────────────────────────────────────────────────────────

describe('checkExpiryMonitors', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('probes a TLS monitor and stores cert details', async () => {
    const ctx = makeCtx([monitorRow()]);
    const tlsProbe = vi.fn(async () => ({
      notAfter: inDays(90),
      issuer: "Let's Encrypt",
      subject: 'rpc.xdc.org',
    }));

    const summary = await checkExpiryMonitors({
      queryFn: ctx.queryFn,
      tlsProbe,
      now: NOW,
    });

    expect(tlsProbe).toHaveBeenCalledWith('rpc.xdc.org', 443);
    expect(summary).toMatchObject({ monitors: 1, checked: 1, errored: 0, alertsFired: 0 });
    const update = ctx.monitorUpdates[0]!;
    expect(update[0]).toBe(1); // monitor id
    expect(update[1]).toBe(inDays(90)); // expires_at
    expect(update[2]).toBe("Let's Encrypt");
    expect(update[3]).toBe('rpc.xdc.org');
  });

  it('resolves open alerts once the endpoint is renewed past all thresholds', async () => {
    const ctx = makeCtx([monitorRow()]);
    const tlsProbe = vi.fn(async () => ({ notAfter: inDays(90), issuer: null, subject: null }));

    const summary = await checkExpiryMonitors({ queryFn: ctx.queryFn, tlsProbe, now: NOW });

    expect(summary.alertsFired).toBe(0);
    expect(summary.alertsResolved).toBe(1);
    expect(ctx.alertResolves[0]).toEqual(['cert_expiry', 'rpc.xdc.org']);
  });

  it('fires a warning alert at the 14-day threshold', async () => {
    const ctx = makeCtx([monitorRow()]);
    const tlsProbe = vi.fn(async () => ({ notAfter: inDays(10), issuer: null, subject: null }));

    const summary = await checkExpiryMonitors({ queryFn: ctx.queryFn, tlsProbe, now: NOW });

    expect(summary.alertsFired).toBe(1);
    const insert = ctx.alertInserts[0]!;
    expect(insert[0]).toBe('rpc.xdc.org'); // node_name
    expect(insert[1]).toBe('cert_expiry'); // rule_type
    expect(insert[2]).toBe('warning'); // severity
    expect(String(insert[4])).toMatch(/expires in 10 day\(s\)/);
    // Fingerprint embeds the expiry date so a renewed cert alerts again.
    expect(String(ctx.alertDedupSelects[0])).toContain('cert_expiry-rpc.xdc.org-443-warning-');
  });

  it('fires a critical alert once expired', async () => {
    const ctx = makeCtx([monitorRow()]);
    const tlsProbe = vi.fn(async () => ({ notAfter: inDays(-2), issuer: null, subject: null }));

    const summary = await checkExpiryMonitors({ queryFn: ctx.queryFn, tlsProbe, now: NOW });

    expect(summary.alertsFired).toBe(1);
    expect(ctx.alertInserts[0]![2]).toBe('critical');
    expect(String(ctx.alertInserts[0]![4])).toMatch(/expired 2 day\(s\) ago/);
  });

  it('does not duplicate an alert that is already active', async () => {
    const ctx = makeCtx([monitorRow()]);
    const tlsProbe = vi.fn(async () => ({ notAfter: inDays(5), issuer: null, subject: null }));

    // First run fires the alert.
    const first = await checkExpiryMonitors({ queryFn: ctx.queryFn, tlsProbe, now: NOW });
    expect(first.alertsFired).toBe(1);

    // Second run sees the active alert and skips the insert.
    const fingerprint = String(ctx.alertDedupSelects[0]);
    const ctx2 = makeCtx([monitorRow()], { activeAlertFingerprints: [fingerprint] });
    const second = await checkExpiryMonitors({ queryFn: ctx2.queryFn, tlsProbe, now: NOW });
    expect(second.alertsFired).toBe(0);
    expect(ctx2.alertInserts).toHaveLength(0);
  });

  it('uses RDAP for domain monitors', async () => {
    const ctx = makeCtx([monitorRow({ id: 9, kind: 'domain', target: 'xdc.org', label: 'xdc.org domain' })]);
    const domainLookup = vi.fn(async () => inDays(20));
    const tlsProbe = vi.fn();

    const summary = await checkExpiryMonitors({
      queryFn: ctx.queryFn,
      tlsProbe,
      domainLookup,
      now: NOW,
    });

    expect(tlsProbe).not.toHaveBeenCalled();
    expect(domainLookup).toHaveBeenCalledWith('xdc.org');
    expect(summary.alertsFired).toBe(1);
    expect(ctx.alertInserts[0]![1]).toBe('domain_expiry');
    expect(ctx.alertInserts[0]![2]).toBe('info'); // 20 days → ≤30d bucket
  });

  it('marks a failing probe on the row and keeps going', async () => {
    const ctx = makeCtx([
      monitorRow({ id: 1, target: 'broken.example.com' }),
      monitorRow({ id: 2, target: 'rpc.xdc.org' }),
    ]);
    const tlsProbe = vi.fn(async (host: string) => {
      if (host === 'broken.example.com') throw new Error('connect ECONNREFUSED');
      return { notAfter: inDays(90), issuer: null, subject: null };
    });

    const summary = await checkExpiryMonitors({ queryFn: ctx.queryFn, tlsProbe, now: NOW });

    expect(summary).toMatchObject({ monitors: 2, checked: 1, errored: 1 });
    // The failed monitor got its last_error update with the message.
    const errUpdate = ctx.monitorUpdates.find((p) => p[0] === 1)!;
    expect(String(errUpdate[1])).toContain('ECONNREFUSED');
  });

  it('short-circuits when the table is missing (migration not applied)', async () => {
    const queryFn = vi.fn(async () => {
      throw new Error('relation "skynet.expiry_monitors" does not exist');
    });
    const summary = await checkExpiryMonitors({ queryFn, now: NOW });
    expect(summary.tableMissing).toBe(true);
    expect(summary.monitors).toBe(0);
  });
});
