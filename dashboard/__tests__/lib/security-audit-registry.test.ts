/**
 * Unit tests for lib/security-audit-registry.ts (#665)
 *
 * Covers the pure logic: audit id/URL/date validation, fail-closed audit
 * normalization, freshness classification, registry summary + merge,
 * disclosure advisory normalization (generic + GitHub shapes), feed body
 * parsing, and feed source resolution from env. Persistence, scanning, and
 * alerting are thin DB/network wrappers and are not exercised here.
 */

import { describe, it, expect } from 'vitest';
import {
  CURATED_BUG_BOUNTY_PROGRAMS,
  CURATED_DISCLOSURE_FEEDS,
  CURATED_SECURITY_AUDITS,
  classifyAuditFreshness,
  computeRegistrySummary,
  isValidAuditId,
  isValidHttpsUrl,
  isValidIsoDate,
  mergeAuditEntries,
  normalizeAdvisory,
  normalizeAuditEntry,
  normalizeDisclosureSeverity,
  parseDisclosureFeedBody,
  resolveDisclosureFeedSources,
  validateAuditInput,
  type SecurityAuditEntry,
} from '@/lib/security-audit-registry';

const NOW = new Date('2026-07-27T00:00:00Z');

function makeEntry(overrides: Partial<SecurityAuditEntry> = {}): SecurityAuditEntry {
  return {
    id: 'firm-xdc-core-2026-01',
    firm: 'ExampleSec',
    scope: 'XDC core protocol',
    auditDate: '2026-01-15',
    reportUrl: 'https://reports.example.com/xdc-core.pdf',
    status: 'completed',
    findings: { critical: 0, high: 1, medium: 2, low: 3 },
    source: 'operator',
    ...overrides,
  };
}

describe('field validation', () => {
  it('validates audit ids as lowercase slugs', () => {
    expect(isValidAuditId('zellic-xdc-core-2026-01')).toBe(true);
    expect(isValidAuditId('ab')).toBe(true);
    expect(isValidAuditId('a')).toBe(false); // too short
    expect(isValidAuditId('Upper-Case')).toBe(false);
    expect(isValidAuditId('-leading')).toBe(false);
    expect(isValidAuditId('has spaces')).toBe(false);
    expect(isValidAuditId('x'.repeat(65))).toBe(false);
  });

  it('accepts only well-formed HTTPS URLs', () => {
    expect(isValidHttpsUrl('https://reports.example.com/a.pdf')).toBe(true);
    expect(isValidHttpsUrl('http://insecure.example.com/a.pdf')).toBe(false);
    expect(isValidHttpsUrl('ftp://files.example.com/a.pdf')).toBe(false);
    expect(isValidHttpsUrl('not a url')).toBe(false);
    expect(isValidHttpsUrl('https://')).toBe(false);
  });

  it('validates ISO calendar dates strictly', () => {
    expect(isValidIsoDate('2026-01-15')).toBe(true);
    expect(isValidIsoDate('2024-02-29')).toBe(true); // leap day
    expect(isValidIsoDate('2025-02-29')).toBe(false); // not a real date
    expect(isValidIsoDate('2026-13-01')).toBe(false);
    expect(isValidIsoDate('2026-1-5')).toBe(false);
    expect(isValidIsoDate('01/15/2026')).toBe(false);
  });
});

describe('validateAuditInput', () => {
  it('accepts a well-formed entry', () => {
    expect(validateAuditInput(makeEntry())).toBeNull();
  });

  it('rejects bad ids, URLs, dates, statuses, and findings', () => {
    expect(validateAuditInput(makeEntry({ id: 'Bad Id' }))).toMatch(/audit id/);
    expect(validateAuditInput(makeEntry({ reportUrl: 'http://x.example.com' }))).toMatch(/reportUrl/);
    expect(validateAuditInput(makeEntry({ auditDate: '15-01-2026' }))).toMatch(/auditDate/);
    expect(validateAuditInput(makeEntry({ status: 'done' as any }))).toMatch(/status/);
    expect(validateAuditInput(makeEntry({ findings: { critical: -1 } as any }))).toMatch(/findings/);
  });
});

describe('normalizeAuditEntry', () => {
  it('normalizes a valid record and defaults findings to zero', () => {
    const entry = normalizeAuditEntry({
      id: 'firm-a-2026',
      firm: 'Firm A',
      scope: 'contracts',
      auditDate: '2026-03-01',
      reportUrl: 'https://firm-a.example.com/report',
      status: 'completed',
    });
    expect(entry).not.toBeNull();
    expect(entry!.findings).toEqual({ critical: 0, high: 0, medium: 0, low: 0 });
    expect(entry!.source).toBe('operator');
  });

  it('fails closed on garbage input', () => {
    expect(normalizeAuditEntry(null)).toBeNull();
    expect(normalizeAuditEntry('audit')).toBeNull();
    expect(normalizeAuditEntry({ id: 'x' })).toBeNull();
    expect(
      normalizeAuditEntry({
        id: 'ok-id',
        firm: 'Firm',
        scope: 'scope',
        auditDate: 'not-a-date',
        reportUrl: 'https://ok.example.com',
        status: 'completed',
      }),
    ).toBeNull();
    expect(
      normalizeAuditEntry({
        id: 'ok-id',
        firm: 'Firm',
        scope: 'scope',
        auditDate: '2026-01-01',
        reportUrl: 'https://ok.example.com',
        status: 'completed',
        findings: { high: 1.5 },
      }),
    ).toBeNull();
  });
});

describe('classifyAuditFreshness', () => {
  it('classifies completed audits by age', () => {
    expect(classifyAuditFreshness({ auditDate: '2026-01-01', status: 'completed' }, NOW)).toBe('current');
    expect(classifyAuditFreshness({ auditDate: '2025-01-01', status: 'completed' }, NOW)).toBe('aging');
    expect(classifyAuditFreshness({ auditDate: '2020-01-01', status: 'completed' }, NOW)).toBe('stale');
  });

  it('treats non-completed audits as pending and bad dates as unknown', () => {
    expect(classifyAuditFreshness({ auditDate: '2026-01-01', status: 'in-progress' }, NOW)).toBe('pending');
    expect(classifyAuditFreshness({ auditDate: '2026-01-01', status: 'planned' }, NOW)).toBe('pending');
    expect(classifyAuditFreshness({ auditDate: 'bogus', status: 'completed' }, NOW)).toBe('unknown');
  });

  it('treats future-dated audits as current', () => {
    expect(classifyAuditFreshness({ auditDate: '2027-01-01', status: 'completed' }, NOW)).toBe('current');
  });
});

describe('computeRegistrySummary', () => {
  it('aggregates status, freshness, firms, and findings', () => {
    const entries = [
      makeEntry({ id: 'a-2026', firm: 'FirmA', auditDate: '2026-01-01', findings: { critical: 1, high: 0, medium: 0, low: 0 } }),
      makeEntry({ id: 'b-2020', firm: 'FirmB', auditDate: '2020-01-01', findings: { critical: 0, high: 2, medium: 1, low: 0 } }),
      makeEntry({ id: 'c-plan', firm: 'FirmA', status: 'planned', auditDate: '2026-12-01', findings: { critical: 0, high: 0, medium: 0, low: 0 } }),
    ];
    const summary = computeRegistrySummary(entries, NOW);
    expect(summary.total).toBe(3);
    expect(summary.byStatus).toEqual({ completed: 2, 'in-progress': 0, planned: 1 });
    expect(summary.byFreshness.current).toBe(1);
    expect(summary.byFreshness.stale).toBe(1);
    expect(summary.byFreshness.pending).toBe(1);
    expect(summary.firms).toBe(2);
    expect(summary.findings).toEqual({ critical: 1, high: 2, medium: 1, low: 0 });
    expect(summary.latestCompletedAuditDate).toBe('2026-01-01');
  });
});

describe('mergeAuditEntries', () => {
  it('unions curated and stored entries, stored winning on id collisions', () => {
    const curated = [makeEntry({ id: 'shared', firm: 'CuratedFirm', source: 'curated' }), makeEntry({ id: 'curated-only', source: 'curated' })];
    const stored = [makeEntry({ id: 'shared', firm: 'OperatorFirm' }), makeEntry({ id: 'stored-only' })];
    const merged = mergeAuditEntries(curated, stored);
    expect(merged.map((e) => e.id).sort()).toEqual(['curated-only', 'shared', 'stored-only']);
    expect(merged.find((e) => e.id === 'shared')!.firm).toBe('OperatorFirm');
  });

  it('sorts newest first', () => {
    const merged = mergeAuditEntries([], [
      makeEntry({ id: 'old', auditDate: '2020-01-01' }),
      makeEntry({ id: 'new', auditDate: '2026-01-01' }),
    ]);
    expect(merged.map((e) => e.id)).toEqual(['new', 'old']);
  });
});

describe('normalizeAdvisory', () => {
  it('normalizes the generic advisory shape', () => {
    const advisory = normalizeAdvisory(
      {
        id: 'CVE-2026-1234',
        title: 'Remote DoS in p2p layer',
        severity: 'HIGH',
        url: 'https://advisories.example.com/CVE-2026-1234',
        publishedAt: '2026-07-01T00:00:00Z',
      },
      'feed-x',
    );
    expect(advisory).toMatchObject({
      id: 'CVE-2026-1234',
      title: 'Remote DoS in p2p layer',
      severity: 'high',
      url: 'https://advisories.example.com/CVE-2026-1234',
      source: 'feed-x',
    });
  });

  it('normalizes the GitHub security-advisory shape', () => {
    const advisory = normalizeAdvisory(
      {
        ghsa_id: 'GHSA-xxxx-yyyy-zzzz',
        cve_id: 'CVE-2026-9999',
        summary: 'Consensus split via malformed block',
        severity: 'critical',
        html_url: 'https://github.com/advisories/GHSA-xxxx-yyyy-zzzz',
        published_at: '2026-06-15T12:00:00Z',
      },
      'github-advisories',
    );
    expect(advisory).toMatchObject({
      id: 'CVE-2026-9999', // cve_id preferred over ghsa_id
      title: 'Consensus split via malformed block',
      severity: 'critical',
      url: 'https://github.com/advisories/GHSA-xxxx-yyyy-zzzz',
      publishedAt: '2026-06-15T12:00:00Z',
    });
  });

  it('fails closed on invalid items', () => {
    expect(normalizeAdvisory(null, 'f')).toBeNull();
    expect(normalizeAdvisory({ id: 'CVE-2026-1' }, 'f')).toBeNull(); // no title
    expect(normalizeAdvisory({ id: 'bad id!', title: 'x', severity: 'high' }, 'f')).toBeNull();
    expect(normalizeAdvisory({ id: 'CVE-2026-1', title: 'x', severity: 'severe' }, 'f')).toBeNull();
    expect(normalizeAdvisory({ id: 'CVE-2026-1', title: 'x', severity: 'high', url: 'http://insecure.example.com' }, 'f')).toBeNull();
    expect(normalizeAdvisory({ id: 'CVE-2026-1', title: 'x', severity: 'high', publishedAt: 'not-a-date' }, 'f')).toBeNull();
  });

  it('validates severity vocabulary case-insensitively', () => {
    expect(normalizeDisclosureSeverity('CRITICAL')).toBe('critical');
    expect(normalizeDisclosureSeverity('Info')).toBe('info');
    expect(normalizeDisclosureSeverity('severe')).toBeNull();
    expect(normalizeDisclosureSeverity(3)).toBeNull();
  });
});

describe('parseDisclosureFeedBody', () => {
  const feed = { id: 'test-feed' };

  it('parses a JSON advisory array, dropping invalid items', () => {
    const body = JSON.stringify([
      { id: 'CVE-2026-1', title: 'one', severity: 'high' },
      { id: 'CVE-2026-2', title: 'two', severity: 'low' },
      { id: 'bad id!', title: 'three', severity: 'low' },
      'a string',
      42,
    ]);
    const advisories = parseDisclosureFeedBody(feed, body);
    expect(advisories.map((a) => a.id)).toEqual(['CVE-2026-1', 'CVE-2026-2']);
    expect(advisories[0]!.source).toBe('test-feed');
  });

  it('returns nothing for malformed JSON or non-array bodies (fail closed)', () => {
    expect(parseDisclosureFeedBody(feed, '{not json')).toEqual([]);
    expect(parseDisclosureFeedBody(feed, '{"a": 1}')).toEqual([]);
  });
});

describe('resolveDisclosureFeedSources', () => {
  it('returns no feeds by default (curated feeds ship disabled)', () => {
    expect(resolveDisclosureFeedSources({})).toEqual([]);
  });

  it('enables curated feeds by id via DISCLOSURE_FEEDS', () => {
    const sources = resolveDisclosureFeedSources({ DISCLOSURE_FEEDS: 'github-advisories' });
    expect(sources.map((s) => s.id)).toEqual(['github-advisories']);
  });

  it('ignores unknown curated feed ids', () => {
    expect(resolveDisclosureFeedSources({ DISCLOSURE_FEEDS: 'nope' })).toEqual([]);
  });

  it('adds operator URLs from DISCLOSURE_FEED_URLS, rejecting non-TLS URLs', () => {
    const sources = resolveDisclosureFeedSources({
      DISCLOSURE_FEED_URLS: 'https://sec.example.com/advisories.json, http://insecure.example.com/x.json, not-a-url',
    });
    expect(sources).toHaveLength(1);
    expect(sources[0]).toMatchObject({ id: 'custom-1', url: 'https://sec.example.com/advisories.json' });
  });
});

describe('registry integrity', () => {
  it('curated audits all validate for their declared fields', () => {
    const ids = new Set<string>();
    for (const audit of CURATED_SECURITY_AUDITS) {
      expect(ids.has(audit.id), audit.id).toBe(false);
      ids.add(audit.id);
      expect(validateAuditInput(audit), audit.id).toBeNull();
      expect(normalizeAuditEntry(audit, audit.source), audit.id).not.toBeNull();
    }
  });

  it('curated disclosure feeds have unique ids, TLS urls, and ship disabled', () => {
    const ids = new Set<string>();
    for (const feed of CURATED_DISCLOSURE_FEEDS) {
      expect(ids.has(feed.id), feed.id).toBe(false);
      ids.add(feed.id);
      expect(feed.url, feed.id).toMatch(/^https:\/\//);
      expect(feed.enabledByDefault, feed.id).toBe(false);
    }
  });

  it('curated bug-bounty programs have unique ids and HTTPS policy pages', () => {
    const ids = new Set<string>();
    for (const program of CURATED_BUG_BOUNTY_PROGRAMS) {
      expect(ids.has(program.id), program.id).toBe(false);
      ids.add(program.id);
      expect(isValidHttpsUrl(program.url), program.id).toBe(true);
      if (program.maxBountyUsd !== null) {
        expect(program.maxBountyUsd, program.id).toBeGreaterThan(0);
      }
    }
  });
});
