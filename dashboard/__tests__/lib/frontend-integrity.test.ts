import { describe, it, expect, vi } from 'vitest';
import {
  checkFrontendIntegrityMonitors,
  hostnameFromUrl,
  canonicalizeDnsRecords,
  dnsRecordsEqual,
  contentHash,
  normalizeFingerprint,
  alertRuleType,
  severityForAspect,
  isMonitorDue,
  MIN_INTERVAL_SECONDS,
  MAX_INTERVAL_SECONDS,
  DEFAULT_INTERVAL_SECONDS,
  type FrontendMonitorRow,
  type DnsRecords,
} from '@/lib/frontend-integrity';

const NOW = new Date('2026-07-26T00:00:00Z');

const DNS_BASELINE: DnsRecords = {
  A: ['203.0.113.10'],
  AAAA: [],
  NS: ['ns1.example.com', 'ns2.example.com'],
};
const TLS_BASELINE = 'aa'.repeat(32);
const CONTENT_BASELINE = 'bb'.repeat(32);

function monitorRow(overrides: Partial<FrontendMonitorRow> = {}): FrontendMonitorRow {
  return {
    id: 1,
    name: 'XDC Foundation',
    url: 'https://xdc.org',
    check_dns: true,
    check_tls: true,
    check_content: true,
    interval_seconds: 3600,
    is_active: true,
    dns_records: DNS_BASELINE,
    tls_fingerprint: TLS_BASELINE,
    content_hash: CONTENT_BASELINE,
    last_checked_at: null,
    last_changed_at: null,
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

function makeCtx(
  rows: FrontendMonitorRow[],
  opts: { activeAlertFingerprints?: string[]; selectError?: Error } = {}
): MockCtx {
  const alertInserts: unknown[][] = [];
  const alertDedupSelects: string[] = [];
  const monitorUpdates: unknown[][] = [];
  const alertResolves: unknown[][] = [];

  const queryFn = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM skynet.frontend_integrity_monitors') && sql.includes('SELECT')) {
      if (opts.selectError) throw opts.selectError;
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
    if (sql.includes('UPDATE skynet.frontend_integrity_monitors')) {
      monitorUpdates.push(params);
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });

  return { queryFn, alertInserts, alertDedupSelects, monitorUpdates, alertResolves };
}

const okDns = async () => ({ ...DNS_BASELINE });
const okTls = async () => TLS_BASELINE;
const okContent = async () => CONTENT_BASELINE;

// ─────────────────────────────────────────────────────────────
// Pure helpers
// ─────────────────────────────────────────────────────────────

describe('hostnameFromUrl', () => {
  it('extracts and lowercases the hostname', () => {
    expect(hostnameFromUrl('https://XDC.org/path?q=1')).toBe('xdc.org');
    expect(hostnameFromUrl('https://rpc.xdc.org:8545')).toBe('rpc.xdc.org');
  });

  it('returns null for unparseable URLs', () => {
    expect(hostnameFromUrl('not a url')).toBeNull();
    expect(hostnameFromUrl('')).toBeNull();
  });
});

describe('canonicalizeDnsRecords / dnsRecordsEqual', () => {
  it('is order- and case-insensitive', () => {
    const a: DnsRecords = { A: ['1.1.1.1', '2.2.2.2'], AAAA: [], NS: ['NS2.EXAMPLE.COM', 'ns1.example.com'] };
    const b: DnsRecords = { A: ['2.2.2.2', '1.1.1.1'], AAAA: [], NS: ['ns1.example.com', 'ns2.example.com'] };
    expect(dnsRecordsEqual(a, b)).toBe(true);
  });

  it('deduplicates records', () => {
    const c = canonicalizeDnsRecords({ A: ['1.1.1.1', '1.1.1.1'], AAAA: [], NS: [] });
    expect(c.A).toEqual(['1.1.1.1']);
  });

  it('detects drift', () => {
    const changed: DnsRecords = { ...DNS_BASELINE, A: ['198.51.100.99'] };
    expect(dnsRecordsEqual(DNS_BASELINE, changed)).toBe(false);
  });
});

describe('contentHash', () => {
  it('hashes page bodies with SHA-256 hex', () => {
    expect(contentHash('hello')).toBe(
      '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824'
    );
    expect(contentHash('a')).not.toBe(contentHash('b'));
  });
});

describe('normalizeFingerprint', () => {
  it('strips colons and lowercases', () => {
    expect(normalizeFingerprint('AA:BB:CC')).toBe('aabbcc');
    expect(normalizeFingerprint('aabbcc')).toBe('aabbcc');
  });
});

describe('alertRuleType / severityForAspect', () => {
  it('maps aspects to distinct rule types', () => {
    expect(alertRuleType('dns')).toBe('frontend_dns_change');
    expect(alertRuleType('tls')).toBe('frontend_tls_change');
    expect(alertRuleType('content')).toBe('frontend_content_change');
  });

  it('treats DNS/TLS drift as critical and content drift as warning', () => {
    expect(severityForAspect('dns')).toBe('critical');
    expect(severityForAspect('tls')).toBe('critical');
    expect(severityForAspect('content')).toBe('warning');
  });
});

describe('isMonitorDue (#761 configurable intervals)', () => {
  it('is due when never checked', () => {
    expect(isMonitorDue({ last_checked_at: null, interval_seconds: 3600 }, NOW)).toBe(true);
  });

  it('respects the per-monitor interval', () => {
    const checked30MinAgo = new Date(NOW.getTime() - 30 * 60_000).toISOString();
    expect(isMonitorDue({ last_checked_at: checked30MinAgo, interval_seconds: 3600 }, NOW)).toBe(false);
    expect(isMonitorDue({ last_checked_at: checked30MinAgo, interval_seconds: 300 }, NOW)).toBe(true);
  });

  it('exposes the documented interval bounds', () => {
    expect(MIN_INTERVAL_SECONDS).toBe(300);
    expect(MAX_INTERVAL_SECONDS).toBe(86_400);
    expect(DEFAULT_INTERVAL_SECONDS).toBe(3600);
  });
});

// ─────────────────────────────────────────────────────────────
// Main check cycle
// ─────────────────────────────────────────────────────────────

describe('checkFrontendIntegrityMonitors', () => {
  it('short-circuits when the table is missing (migration 161 not applied)', async () => {
    const ctx = makeCtx([], { selectError: new Error('relation "skynet.frontend_integrity_monitors" does not exist') });
    const summary = await checkFrontendIntegrityMonitors({ queryFn: ctx.queryFn, now: NOW });
    expect(summary.tableMissing).toBe(true);
    expect(summary.monitors).toBe(0);
  });

  it('establishes baselines on first successful probe without alerting', async () => {
    const row = monitorRow({ dns_records: null, tls_fingerprint: null, content_hash: null });
    const ctx = makeCtx([row]);
    const summary = await checkFrontendIntegrityMonitors({
      queryFn: ctx.queryFn,
      dnsProbe: okDns,
      tlsProbe: okTls,
      contentProbe: okContent,
      now: NOW,
    });

    expect(summary.checked).toBe(1);
    expect(summary.baselinesSet).toBe(3);
    expect(summary.alertsFired).toBe(0);
    expect(ctx.alertInserts).toHaveLength(0);

    // Baselines persisted via COALESCE'd update params.
    const update = ctx.monitorUpdates.at(-1)!;
    expect(update[1]).toEqual(DNS_BASELINE);
    expect(update[2]).toBe(TLS_BASELINE);
    expect(update[3]).toBe(CONTENT_BASELINE);
    expect(update[4]).toBe(false); // no drift
    expect(update[5]).toBeNull(); // no error note
  });

  it('skips monitors whose own interval has not elapsed', async () => {
    const row = monitorRow({
      last_checked_at: new Date(NOW.getTime() - 10 * 60_000).toISOString(),
      interval_seconds: 3600,
    });
    const ctx = makeCtx([row]);
    const summary = await checkFrontendIntegrityMonitors({
      queryFn: ctx.queryFn,
      dnsProbe: okDns,
      tlsProbe: okTls,
      contentProbe: okContent,
      now: NOW,
    });
    expect(summary.monitors).toBe(1);
    expect(summary.due).toBe(0);
    expect(summary.checked).toBe(0);
    expect(ctx.monitorUpdates).toHaveLength(0);
  });

  it('fires a critical deduped alert on DNS drift and stamps last_changed_at', async () => {
    const hijacked: DnsRecords = { ...DNS_BASELINE, A: ['198.51.100.99'] };
    const ctx = makeCtx([monitorRow()]);
    const summary = await checkFrontendIntegrityMonitors({
      queryFn: ctx.queryFn,
      dnsProbe: async () => hijacked,
      tlsProbe: okTls,
      contentProbe: okContent,
      now: NOW,
    });

    expect(summary.alertsFired).toBe(1);
    const [nodeName, ruleType, severity, , , fingerprint] = ctx.alertInserts[0] as string[];
    expect(nodeName).toBe('https://xdc.org');
    expect(ruleType).toBe('frontend_dns_change');
    expect(severity).toBe('critical');
    expect(fingerprint).toContain('frontend_dns_change-1-');

    // TLS/content still at baseline → their drift alerts (none) are resolved;
    // the update marks drift.
    const update = ctx.monitorUpdates.at(-1)!;
    expect(update[4]).toBe(true); // drifted → last_changed_at = NOW()
  });

  it('fires only a warning alert on content drift', async () => {
    const ctx = makeCtx([monitorRow()]);
    const summary = await checkFrontendIntegrityMonitors({
      queryFn: ctx.queryFn,
      dnsProbe: okDns,
      tlsProbe: okTls,
      contentProbe: async () => 'cc'.repeat(32),
      now: NOW,
    });

    expect(summary.alertsFired).toBe(1);
    const [, ruleType, severity] = ctx.alertInserts[0] as string[];
    expect(ruleType).toBe('frontend_content_change');
    expect(severity).toBe('warning');
  });

  it('does not duplicate an alert already active for the same drift', async () => {
    const driftedFp = 'dd'.repeat(32);
    const fingerprint = `frontend_tls_change-1-${driftedFp}`;
    const ctx = makeCtx([monitorRow()], { activeAlertFingerprints: [fingerprint] });
    const summary = await checkFrontendIntegrityMonitors({
      queryFn: ctx.queryFn,
      dnsProbe: okDns,
      tlsProbe: async () => driftedFp,
      contentProbe: okContent,
      now: NOW,
    });
    expect(summary.alertsFired).toBe(0);
    expect(ctx.alertInserts).toHaveLength(0);
    expect(ctx.alertDedupSelects).toContain(fingerprint);
  });

  it('resolves open drift alerts when the value returns to baseline', async () => {
    const ctx = makeCtx([monitorRow()]);
    const summary = await checkFrontendIntegrityMonitors({
      queryFn: ctx.queryFn,
      dnsProbe: okDns,
      tlsProbe: okTls,
      contentProbe: okContent,
      now: NOW,
    });
    expect(summary.alertsFired).toBe(0);
    expect(summary.alertsResolved).toBe(3); // one resolve per enabled aspect
    const ruleTypes = ctx.alertResolves.map((p) => p[0]);
    expect(ruleTypes).toEqual([
      'frontend_dns_change',
      'frontend_tls_change',
      'frontend_content_change',
    ]);
  });

  it('marks the monitor errored when every enabled aspect fails — and never throws', async () => {
    const ctx = makeCtx([monitorRow()]);
    const boom = async () => {
      throw new Error('connection refused');
    };
    const summary = await checkFrontendIntegrityMonitors({
      queryFn: ctx.queryFn,
      dnsProbe: boom,
      tlsProbe: boom,
      contentProbe: boom,
      now: NOW,
    });

    expect(summary.errored).toBe(1);
    expect(summary.checked).toBe(0);
    expect(summary.alertsFired).toBe(0);
    const update = ctx.monitorUpdates.at(-1)!;
    expect(String(update[1])).toContain('connection refused');
  });

  it('keeps partial successes when one aspect fails', async () => {
    const row = monitorRow({ dns_records: null, tls_fingerprint: null, content_hash: null });
    const ctx = makeCtx([row]);
    const summary = await checkFrontendIntegrityMonitors({
      queryFn: ctx.queryFn,
      dnsProbe: async () => {
        throw new Error('SERVFAIL');
      },
      tlsProbe: okTls,
      contentProbe: okContent,
      now: NOW,
    });

    expect(summary.errored).toBe(0);
    expect(summary.checked).toBe(1);
    expect(summary.baselinesSet).toBe(2); // tls + content only
    const update = ctx.monitorUpdates.at(-1)!;
    expect(update[1]).toBeNull(); // dns baseline untouched (COALESCE keeps old value)
    expect(update[2]).toBe(TLS_BASELINE);
    expect(String(update[5])).toContain('dns: SERVFAIL');
  });

  it('marks monitors with an unparseable URL errored without probing', async () => {
    const ctx = makeCtx([monitorRow({ url: 'not a url' })]);
    const dnsProbe = vi.fn(okDns);
    const summary = await checkFrontendIntegrityMonitors({
      queryFn: ctx.queryFn,
      dnsProbe,
      tlsProbe: okTls,
      contentProbe: okContent,
      now: NOW,
    });
    expect(summary.errored).toBe(1);
    expect(dnsProbe).not.toHaveBeenCalled();
  });

  it('only probes the aspects enabled on the monitor', async () => {
    const row = monitorRow({ check_dns: true, check_tls: false, check_content: false });
    const ctx = makeCtx([row]);
    const tlsProbe = vi.fn(okTls);
    const contentProbe = vi.fn(okContent);
    const summary = await checkFrontendIntegrityMonitors({
      queryFn: ctx.queryFn,
      dnsProbe: okDns,
      tlsProbe,
      contentProbe,
      now: NOW,
    });
    expect(summary.checked).toBe(1);
    expect(tlsProbe).not.toHaveBeenCalled();
    expect(contentProbe).not.toHaveBeenCalled();
  });
});
