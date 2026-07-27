/**
 * Issue #665 — Security audit registry + bug-bounty/disclosure feed.
 *
 * Three related capabilities:
 *
 *   1. Audit registry: a curated in-git list of security audits covering the
 *      XDC protocol, client implementations, contracts, and infrastructure
 *      (CURATED_SECURITY_AUDITS, extended in git as reports are published,
 *      mirroring the client CVE registry pattern), plus operator-registered
 *      audits submitted via POST /api/v1/security/audits and persisted in
 *      skynet.security_audits (migration 207). Each entry is strictly
 *      validated (slug id, HTTPS report URL, ISO date, status vocabulary,
 *      non-negative finding counts) — registry data fails closed. Entries
 *      are classified by freshness (current / aging / stale) so operators
 *      can see audit coverage going stale at a glance.
 *   2. Bug-bounty programs: a curated in-git list of active bug-bounty /
 *      responsible-disclosure programs (CURATED_BUG_BOUNTY_PROGRAMS),
 *      surfaced read-only through the audits API.
 *   3. Disclosure feed: operator-enabled external advisory feeds
 *      (DISCLOSURE_FEEDS allowlist of CURATED_DISCLOSURE_FEEDS ids and/or
 *      DISCLOSURE_FEED_URLS operator URLs, JSON format). The
 *      DisclosureFeedMonitor job fetches enabled feeds (bounded timeout,
 *      byte cap, failure-tolerant), parses advisories fail-closed, upserts
 *      them into skynet.security_disclosures, and raises one deduped
 *      skynet.alerts row per critical/high advisory.
 *
 * Surfacing:
 *   GET  /api/v1/security/audits       registry + freshness summary + programs
 *   POST /api/v1/security/audits       register an audit (authenticated)
 *   GET  /api/v1/security/disclosures  disclosure feed items
 *   POST /api/v1/security/disclosures  trigger an out-of-band feed scan
 *
 * Configuration (all optional, env-overridable):
 *   DISCLOSURE_FEED_SCAN_INTERVAL_MS  scan interval, default 21600000 (6 h)
 *   DISCLOSURE_FEEDS                  comma-separated CURATED_DISCLOSURE_FEEDS ids
 *   DISCLOSURE_FEED_URLS              extra HTTPS JSON feeds, comma-separated
 *   ENABLE_DISCLOSURE_FEED_MONITOR    set 'false' to disable the job
 *
 * All network fetches and database writes are failure-tolerant: monitoring
 * must never take the job down, and a missing migration degrades silently.
 */

import { query, queryAll } from '@/lib/db';
import { logger } from '@/lib/logger';
import { scheduleJob } from '@/lib/job-monitor';

export const DEFAULT_DISCLOSURE_SCAN_INTERVAL_MS = 6 * 60 * 60_000;
export const FEED_FETCH_TIMEOUT_MS = 10_000;
export const FEED_MAX_BYTES = 2 * 1024 * 1024; // a runaway feed must not OOM the scan
export const FEED_MAX_ADVISORIES = 500;

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// ─────────────────────────────────────────────────────────────
// Audit registry (pure — unit-tested)
// ─────────────────────────────────────────────────────────────

export type AuditStatus = 'completed' | 'in-progress' | 'planned';
export const AUDIT_STATUSES: AuditStatus[] = ['completed', 'in-progress', 'planned'];

export interface AuditFindings {
  critical: number;
  high: number;
  medium: number;
  low: number;
}

export interface SecurityAuditEntry {
  /** Stable slug id, e.g. "zellic-xdc-core-2026-01". */
  id: string;
  /** Auditing firm (or 'internal' / 'community'). */
  firm: string;
  /** What was audited (protocol, client, contracts, infra…). */
  scope: string;
  /** Completion/publication date, ISO YYYY-MM-DD. */
  auditDate: string;
  /** Public report URL (HTTPS only). */
  reportUrl: string;
  status: AuditStatus;
  findings: AuditFindings;
  /** Origin label: 'curated' or 'operator'. */
  source: string;
  notes?: string;
}

const AUDIT_ID_RE = /^[a-z0-9][a-z0-9-]{1,63}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isValidAuditId(value: string): boolean {
  return AUDIT_ID_RE.test(value);
}

/** Report URLs must be fetched over TLS. */
export function isValidHttpsUrl(value: string): boolean {
  if (!/^https:\/\//.test(value)) return false;
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

/** Strict YYYY-MM-DD calendar date. */
export function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isValidCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100_000;
}

function normalizeFindings(raw: unknown): AuditFindings | null {
  if (raw === undefined || raw === null) {
    return { critical: 0, high: 0, medium: 0, low: 0 };
  }
  if (typeof raw !== 'object') return null;
  const f = raw as Record<string, unknown>;
  const critical = f.critical ?? 0;
  const high = f.high ?? 0;
  const medium = f.medium ?? 0;
  const low = f.low ?? 0;
  if (!isValidCount(critical) || !isValidCount(high) || !isValidCount(medium) || !isValidCount(low)) {
    return null;
  }
  return { critical, high, medium, low };
}

/**
 * Semantic validation for an audit submission. Returns a human-readable
 * error string, or null when the entry is valid. Used by the API route
 * after zod shape validation (mirrors validateAnswers in #684).
 */
export function validateAuditInput(input: {
  id: string;
  firm: string;
  scope: string;
  auditDate: string;
  reportUrl: string;
  status: string;
  findings?: Partial<AuditFindings> | null;
}): string | null {
  if (!isValidAuditId(input.id)) {
    return `Invalid audit id "${input.id}" (expected lowercase slug, 2-64 chars)`;
  }
  if (!isValidHttpsUrl(input.reportUrl)) {
    return `Invalid reportUrl "${input.reportUrl}" (expected a valid https:// URL)`;
  }
  if (!isValidIsoDate(input.auditDate)) {
    return `Invalid auditDate "${input.auditDate}" (expected YYYY-MM-DD)`;
  }
  if (!AUDIT_STATUSES.includes(input.status as AuditStatus)) {
    return `Invalid status "${input.status}" (expected ${AUDIT_STATUSES.join(' | ')})`;
  }
  if (normalizeFindings(input.findings) === null) {
    return 'Invalid findings (expected non-negative integers: critical, high, medium, low)';
  }
  return null;
}

/**
 * Normalize an untrusted audit record (feed/DB-side) into a registry entry.
 * Returns null for anything that does not strictly validate — registry data
 * is hostile input and fails closed.
 */
export function normalizeAuditEntry(raw: unknown, source = 'operator'): SecurityAuditEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.firm !== 'string' || typeof r.scope !== 'string') return null;
  if (typeof r.auditDate !== 'string' || typeof r.reportUrl !== 'string' || typeof r.status !== 'string') return null;
  const entry: SecurityAuditEntry = {
    id: r.id.trim(),
    firm: r.firm.trim(),
    scope: r.scope.trim(),
    auditDate: r.auditDate.trim(),
    reportUrl: r.reportUrl.trim(),
    status: r.status as AuditStatus,
    findings: { critical: 0, high: 0, medium: 0, low: 0 },
    source,
    ...(typeof r.notes === 'string' && r.notes.length > 0 ? { notes: r.notes } : {}),
  };
  if (entry.firm.length === 0 || entry.scope.length === 0) return null;
  if (validateAuditInput(entry) !== null) return null;
  const findings = normalizeFindings(r.findings);
  if (findings === null) return null;
  entry.findings = findings;
  return entry;
}

/**
 * Curated in-git audit registry, extended as reports are published (mirrors
 * the CLIENT_CVE_REGISTRY pattern in lib/client-cve-monitor). Seeded with a
 * placeholder — only audits with a public, verifiable report belong here.
 */
export const CURATED_SECURITY_AUDITS: SecurityAuditEntry[] = [
  {
    id: 'registry-placeholder',
    firm: 'n/a',
    scope:
      'Placeholder entry kept so the curated registry is never empty; real audits are appended in git as public reports are published.',
    auditDate: '1970-01-01',
    reportUrl: 'https://github.com/XDCIndia/SkyNet',
    status: 'planned',
    findings: { critical: 0, high: 0, medium: 0, low: 0 },
    source: 'curated',
    notes: 'Not a real audit; do not treat as coverage.',
  },
];

// ─────────────────────────────────────────────────────────────
// Audit freshness (pure — unit-tested)
// ─────────────────────────────────────────────────────────────

export type AuditFreshness = 'current' | 'aging' | 'stale' | 'pending' | 'unknown';

export const AUDIT_AGING_THRESHOLD_DAYS = 365;
export const AUDIT_STALE_THRESHOLD_DAYS = 730;

const DAY_MS = 24 * 60 * 60_000;

/**
 * Classify how fresh a completed audit is. 'planned' / 'in-progress' audits
 * are 'pending' (not coverage yet); an unparseable date is 'unknown'.
 */
export function classifyAuditFreshness(
  entry: Pick<SecurityAuditEntry, 'auditDate' | 'status'>,
  now: Date = new Date(),
): AuditFreshness {
  if (entry.status !== 'completed') return 'pending';
  if (!isValidIsoDate(entry.auditDate)) return 'unknown';
  const ageDays = (now.getTime() - new Date(`${entry.auditDate}T00:00:00Z`).getTime()) / DAY_MS;
  if (ageDays < 0) return 'current'; // dated in the future — treat as fresh
  if (ageDays <= AUDIT_AGING_THRESHOLD_DAYS) return 'current';
  if (ageDays <= AUDIT_STALE_THRESHOLD_DAYS) return 'aging';
  return 'stale';
}

export interface AuditRegistrySummary {
  total: number;
  byStatus: Record<AuditStatus, number>;
  byFreshness: Record<AuditFreshness, number>;
  firms: number;
  findings: AuditFindings;
  /** Newest completed audit date, or null when none is completed. */
  latestCompletedAuditDate: string | null;
}

/** Aggregate the registry into the summary the API/UI renders. */
export function computeRegistrySummary(entries: SecurityAuditEntry[], now: Date = new Date()): AuditRegistrySummary {
  const summary: AuditRegistrySummary = {
    total: entries.length,
    byStatus: { completed: 0, 'in-progress': 0, planned: 0 },
    byFreshness: { current: 0, aging: 0, stale: 0, pending: 0, unknown: 0 },
    firms: new Set(entries.map((e) => e.firm)).size,
    findings: { critical: 0, high: 0, medium: 0, low: 0 },
    latestCompletedAuditDate: null,
  };
  for (const entry of entries) {
    summary.byStatus[entry.status] += 1;
    summary.byFreshness[classifyAuditFreshness(entry, now)] += 1;
    summary.findings.critical += entry.findings.critical;
    summary.findings.high += entry.findings.high;
    summary.findings.medium += entry.findings.medium;
    summary.findings.low += entry.findings.low;
    if (entry.status === 'completed' && isValidIsoDate(entry.auditDate)) {
      if (summary.latestCompletedAuditDate === null || entry.auditDate > summary.latestCompletedAuditDate) {
        summary.latestCompletedAuditDate = entry.auditDate;
      }
    }
  }
  return summary;
}

/**
 * Merge curated and operator-registered audits into one registry. Entries
 * are keyed by id; a stored (operator) entry wins over a curated entry with
 * the same id so operators can correct in-git data without a redeploy.
 * Sorted by audit date, newest first (unparseable dates last).
 */
export function mergeAuditEntries(
  curated: SecurityAuditEntry[],
  stored: SecurityAuditEntry[],
): SecurityAuditEntry[] {
  const byId = new Map<string, SecurityAuditEntry>();
  for (const entry of curated) byId.set(entry.id, entry);
  for (const entry of stored) byId.set(entry.id, entry);
  return [...byId.values()].sort((a, b) => {
    const aValid = isValidIsoDate(a.auditDate);
    const bValid = isValidIsoDate(b.auditDate);
    if (aValid && bValid) return b.auditDate.localeCompare(a.auditDate);
    if (aValid) return -1;
    if (bValid) return 1;
    return a.id.localeCompare(b.id);
  });
}

// ─────────────────────────────────────────────────────────────
// Bug-bounty programs (pure — unit-tested)
// ─────────────────────────────────────────────────────────────

export interface BugBountyProgram {
  id: string;
  name: string;
  /** Hosting platform ('immunefi', 'hackenproof', 'self-hosted', …). */
  platform: string;
  /** Program policy page (HTTPS only). */
  url: string;
  scope: string;
  /** Advertised maximum bounty in USD, null when not advertised. */
  maxBountyUsd: number | null;
  active: boolean;
}

/**
 * Curated in-git bug-bounty / responsible-disclosure programs, extended in
 * git as programs launch (mirrors CURATED_THREAT_IOCS). Seeded with a
 * placeholder — only programs with a public policy page belong here.
 */
export const CURATED_BUG_BOUNTY_PROGRAMS: BugBountyProgram[] = [
  {
    id: 'program-placeholder',
    name: 'Placeholder — no curated program registered yet',
    platform: 'n/a',
    url: 'https://github.com/XDCIndia/SkyNet',
    scope: 'Placeholder entry kept so the curated list is never empty; real programs are appended in git.',
    maxBountyUsd: null,
    active: false,
  },
];

// ─────────────────────────────────────────────────────────────
// Disclosure feed (pure — unit-tested)
// ─────────────────────────────────────────────────────────────

export type DisclosureSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
export const DISCLOSURE_SEVERITIES: DisclosureSeverity[] = ['critical', 'high', 'medium', 'low', 'info'];

export interface DisclosureFeedSource {
  id: string;
  name: string;
  url: string;
  /**
   * Curated feeds ship disabled; operators opt in via DISCLOSURE_FEEDS.
   * Feeds declared through DISCLOSURE_FEED_URLS are always enabled (the
   * operator explicitly configured them).
   */
  enabledByDefault: boolean;
}

export interface DisclosureAdvisory {
  /** Advisory identifier (CVE id, GHSA id, or feed-specific slug). */
  id: string;
  title: string;
  severity: DisclosureSeverity;
  url?: string;
  /** ISO publication timestamp when the feed provides one. */
  publishedAt?: string;
  /** Origin label: the feed id. */
  source: string;
}

/** Advisory ids: CVE / GHSA / feed slugs — alnum with . _ : - separators. */
const ADVISORY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{1,127}$/;

export function isValidAdvisoryId(value: string): boolean {
  return ADVISORY_ID_RE.test(value);
}

export function normalizeDisclosureSeverity(raw: unknown): DisclosureSeverity | null {
  if (typeof raw !== 'string') return null;
  const severity = raw.trim().toLowerCase();
  return (DISCLOSURE_SEVERITIES as string[]).includes(severity) ? (severity as DisclosureSeverity) : null;
}

/**
 * Well-known public advisory feeds. All disabled by default — enabling one
 * is a deliberate operator decision (DISCLOSURE_FEEDS=github-advisories),
 * and a dead URL only logs, never pages.
 */
export const CURATED_DISCLOSURE_FEEDS: DisclosureFeedSource[] = [
  {
    id: 'github-advisories',
    name: 'GitHub global security advisories',
    url: 'https://api.github.com/advisories?per_page=100',
    enabledByDefault: false,
  },
];

/**
 * Normalize one advisory object into a DisclosureAdvisory. Accepts both the
 * generic shape ({ id, title, severity, url?, publishedAt? }) and the GitHub
 * security-advisory shape ({ ghsa_id / cve_id, summary, severity, html_url,
 * published_at }). Returns null for anything that does not strictly
 * validate — feed data is hostile input and fails closed.
 */
export function normalizeAdvisory(raw: unknown, source: string): DisclosureAdvisory | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;

  const id = typeof r.id === 'string' ? r.id : typeof r.cve_id === 'string' ? r.cve_id : typeof r.ghsa_id === 'string' ? r.ghsa_id : null;
  const title = typeof r.title === 'string' ? r.title : typeof r.summary === 'string' ? r.summary : null;
  const url = typeof r.url === 'string' ? r.url : typeof r.html_url === 'string' ? r.html_url : undefined;
  const publishedAt =
    typeof r.publishedAt === 'string' ? r.publishedAt : typeof r.published_at === 'string' ? r.published_at : undefined;

  if (id === null || title === null) return null;
  const trimmedId = id.trim();
  const trimmedTitle = title.trim();
  if (!isValidAdvisoryId(trimmedId) || trimmedTitle.length === 0 || trimmedTitle.length > 500) return null;
  const severity = normalizeDisclosureSeverity(r.severity);
  if (severity === null) return null;
  if (url !== undefined && !isValidHttpsUrl(url.trim())) return null;
  if (publishedAt !== undefined && Number.isNaN(new Date(publishedAt).getTime())) return null;

  return {
    id: trimmedId,
    title: trimmedTitle,
    severity,
    ...(url !== undefined ? { url: url.trim() } : {}),
    ...(publishedAt !== undefined ? { publishedAt } : {}),
    source,
  };
}

/**
 * Parse a disclosure feed body into validated advisories. The body must be
 * a JSON array; items that do not validate are dropped (fail closed) and
 * the result is capped at FEED_MAX_ADVISORIES so a runaway feed cannot
 * flood the disclosures table.
 */
export function parseDisclosureFeedBody(
  feed: Pick<DisclosureFeedSource, 'id'>,
  body: string,
): DisclosureAdvisory[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return []; // malformed JSON body — fail closed
  }
  if (!Array.isArray(parsed)) return [];
  const advisories: DisclosureAdvisory[] = [];
  for (const item of parsed) {
    const advisory = normalizeAdvisory(item, feed.id);
    if (advisory) advisories.push(advisory);
    if (advisories.length >= FEED_MAX_ADVISORIES) break;
  }
  return advisories;
}

/**
 * Resolve the active disclosure feed set: curated feeds enabled via
 * DISCLOSURE_FEEDS (or enabledByDefault) plus operator URLs from
 * DISCLOSURE_FEED_URLS (comma-separated HTTPS URLs returning a JSON
 * advisory array).
 */
export function resolveDisclosureFeedSources(
  env: Record<string, string | undefined> = process.env,
): DisclosureFeedSource[] {
  const enabledIds = new Set(
    (env.DISCLOSURE_FEEDS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );
  const sources: DisclosureFeedSource[] = CURATED_DISCLOSURE_FEEDS.filter(
    (f) => f.enabledByDefault || enabledIds.has(f.id),
  );

  let index = 0;
  for (const entry of (env.DISCLOSURE_FEED_URLS ?? '').split(',')) {
    const url = entry.trim();
    if (url.length === 0) continue;
    if (!isValidHttpsUrl(url)) continue; // feeds must be fetched over TLS
    index += 1;
    sources.push({ id: `custom-${index}`, name: url, url, enabledByDefault: true });
  }
  return sources;
}

// ─────────────────────────────────────────────────────────────
// Persistence + alerting
// ─────────────────────────────────────────────────────────────

export interface SecurityAuditRow {
  id: string;
  audit_id: string;
  firm: string;
  scope: string;
  audit_date: string;
  report_url: string;
  status: AuditStatus;
  findings_critical: number;
  findings_high: number;
  findings_medium: number;
  findings_low: number;
  source: string;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface SecurityDisclosureRow {
  id: string;
  advisory_id: string;
  title: string;
  severity: DisclosureSeverity;
  url: string | null;
  source: string;
  published_at: string | null;
  first_seen_at: string;
  last_seen_at: string;
}

function rowToAuditEntry(row: SecurityAuditRow): SecurityAuditEntry | null {
  const auditDate = typeof row.audit_date === 'string' ? row.audit_date.slice(0, 10) : '';
  return normalizeAuditEntry(
    {
      id: row.audit_id,
      firm: row.firm,
      scope: row.scope,
      auditDate,
      reportUrl: row.report_url,
      status: row.status,
      findings: {
        critical: Number(row.findings_critical),
        high: Number(row.findings_high),
        medium: Number(row.findings_medium),
        low: Number(row.findings_low),
      },
      ...(row.notes ? { notes: row.notes } : {}),
    },
    row.source || 'operator',
  );
}

/** Insert or update one operator-registered audit (migration 207). */
export async function registerAudit(entry: SecurityAuditEntry): Promise<void> {
  await query(
    `INSERT INTO skynet.security_audits
       (audit_id, firm, scope, audit_date, report_url, status,
        findings_critical, findings_high, findings_medium, findings_low, source, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (audit_id) DO UPDATE SET
       firm             = EXCLUDED.firm,
       scope            = EXCLUDED.scope,
       audit_date       = EXCLUDED.audit_date,
       report_url       = EXCLUDED.report_url,
       status           = EXCLUDED.status,
       findings_critical = EXCLUDED.findings_critical,
       findings_high    = EXCLUDED.findings_high,
       findings_medium  = EXCLUDED.findings_medium,
       findings_low     = EXCLUDED.findings_low,
       notes            = EXCLUDED.notes,
       updated_at       = NOW()`,
    [
      entry.id,
      entry.firm,
      entry.scope,
      entry.auditDate,
      entry.reportUrl,
      entry.status,
      entry.findings.critical,
      entry.findings.high,
      entry.findings.medium,
      entry.findings.low,
      entry.source,
      entry.notes ?? null,
    ],
  );
}

/**
 * Operator-registered audits from skynet.security_audits. Rows that fail
 * normalization are dropped (fail closed). `storageReady` is false when
 * migration 207 has not been applied yet.
 */
export async function getStoredAudits(options: { limit?: number } = {}): Promise<{
  rows: SecurityAuditEntry[];
  storageReady: boolean;
}> {
  const limit = Math.min(Math.max(options.limit ?? 500, 1), 1000);
  try {
    const rows = await queryAll<SecurityAuditRow>(
      `SELECT id, audit_id, firm, scope, audit_date, report_url, status,
              findings_critical, findings_high, findings_medium, findings_low,
              source, notes, created_at, updated_at
         FROM skynet.security_audits
        ORDER BY audit_date DESC NULLS LAST
        LIMIT $1`,
      [limit],
    );
    return {
      rows: rows.map(rowToAuditEntry).filter((e): e is SecurityAuditEntry => e !== null),
      storageReady: true,
    };
  } catch (err: any) {
    if (!err?.message?.includes('does not exist')) throw err;
    return { rows: [], storageReady: false };
  }
}

/** The full registry: curated entries merged with operator-registered ones. */
export async function getAuditRegistry(now: Date = new Date()): Promise<{
  entries: SecurityAuditEntry[];
  summary: AuditRegistrySummary;
  storageReady: boolean;
}> {
  const { rows, storageReady } = await getStoredAudits();
  const entries = mergeAuditEntries(CURATED_SECURITY_AUDITS, rows);
  return { entries, summary: computeRegistrySummary(entries, now), storageReady };
}

/** Stored disclosures for the API/UI (migration 207). */
export async function getDisclosures(options: {
  severity?: DisclosureSeverity;
  limit?: number;
} = {}): Promise<{ rows: SecurityDisclosureRow[]; storageReady: boolean }> {
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000);
  const severity = options.severity;
  try {
    const rows = await queryAll<SecurityDisclosureRow>(
      `SELECT id, advisory_id, title, severity, url, source,
              published_at, first_seen_at, last_seen_at
         FROM skynet.security_disclosures
        ${severity ? 'WHERE severity = $2' : ''}
        ORDER BY last_seen_at DESC
        LIMIT $1`,
      severity ? [limit, severity] : [limit],
    );
    return { rows, storageReady: true };
  } catch (err: any) {
    if (!err?.message?.includes('does not exist')) throw err;
    return { rows: [], storageReady: false };
  }
}

function disclosureFingerprint(advisory: DisclosureAdvisory): string {
  return `security-disclosure-${advisory.source}-${advisory.id}`;
}

export function buildDisclosureAlertMessage(advisory: DisclosureAdvisory): string {
  return (
    `Security disclosure [${advisory.severity}] ${advisory.id}: ${advisory.title}` +
    ` (feed: ${advisory.source})` +
    (advisory.url ? ` — ${advisory.url}` : '')
  );
}

async function persistAdvisory(advisory: DisclosureAdvisory): Promise<void> {
  await query(
    `INSERT INTO skynet.security_disclosures
       (advisory_id, title, severity, url, source, published_at, first_seen_at, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())
     ON CONFLICT (advisory_id, source) DO UPDATE SET
       title        = EXCLUDED.title,
       severity     = EXCLUDED.severity,
       url          = EXCLUDED.url,
       published_at = EXCLUDED.published_at,
       last_seen_at = NOW()`,
    [
      advisory.id,
      advisory.title,
      advisory.severity,
      advisory.url ?? null,
      advisory.source,
      advisory.publishedAt ?? null,
    ],
  );
}

async function raiseDisclosureAlert(advisory: DisclosureAdvisory): Promise<void> {
  // critical advisories page as critical; high advisories as warning.
  const severity = advisory.severity === 'critical' ? 'critical' : 'warning';
  await query(
    `INSERT INTO skynet.alerts
       (severity, title, message, status, fingerprint, triggered_at)
     VALUES ($1, $2, $3, 'active', $4, NOW())
     ON CONFLICT (fingerprint) DO UPDATE SET triggered_at = NOW(), status = 'active', message = EXCLUDED.message`,
    [
      severity,
      `Security disclosure: ${advisory.id} (${advisory.severity})`,
      buildDisclosureAlertMessage(advisory),
      disclosureFingerprint(advisory),
    ],
  ).catch(() => {}); // alerts table may not exist yet
}

// ─────────────────────────────────────────────────────────────
// Feed fetching (failure-tolerant)
// ─────────────────────────────────────────────────────────────

async function fetchDisclosureFeed(feed: DisclosureFeedSource): Promise<DisclosureAdvisory[]> {
  const res = await fetch(feed.url, {
    signal: AbortSignal.timeout(FEED_FETCH_TIMEOUT_MS),
    headers: { 'User-Agent': 'xdc-skynet-disclosure-feed/1.0', Accept: 'application/json' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.text()).slice(0, FEED_MAX_BYTES);
  return parseDisclosureFeedBody(feed, body);
}

// ─────────────────────────────────────────────────────────────
// Job entry points
// ─────────────────────────────────────────────────────────────

export interface DisclosureScanSummary {
  feedsFetched: number;
  feedsFailed: number;
  advisoriesLoaded: number;
  advisoriesPersisted: number;
  alertsRaised: number;
  storageReady: boolean;
}

/**
 * One scan cycle: fetch enabled disclosure feeds, upsert advisories, and
 * raise one deduped alert per critical/high advisory. Never throws — a feed
 * outage or DB hiccup must not take the job down.
 */
export async function runDisclosureFeedScan(): Promise<DisclosureScanSummary> {
  const summary: DisclosureScanSummary = {
    feedsFetched: 0,
    feedsFailed: 0,
    advisoriesLoaded: 0,
    advisoriesPersisted: 0,
    alertsRaised: 0,
    storageReady: true,
  };

  const advisories: DisclosureAdvisory[] = [];
  for (const feed of resolveDisclosureFeedSources()) {
    try {
      advisories.push(...(await fetchDisclosureFeed(feed)));
      summary.feedsFetched += 1;
    } catch (err: any) {
      summary.feedsFailed += 1;
      logger.warn('[DisclosureFeed] Feed fetch failed', {
        feed: feed.id,
        url: feed.url,
        message: err?.message ?? String(err),
      });
    }
  }
  summary.advisoriesLoaded = advisories.length;

  for (const advisory of advisories) {
    try {
      await persistAdvisory(advisory);
      summary.advisoriesPersisted += 1;
    } catch (err: any) {
      if (err?.message?.includes('does not exist')) {
        summary.storageReady = false; // migration 207 not applied — keep alerting
      } else {
        logger.error('[DisclosureFeed] Failed to persist advisory', { message: err?.message ?? String(err) });
      }
    }
    if (advisory.severity === 'critical' || advisory.severity === 'high') {
      logger.warn('[DisclosureFeed] Severe advisory observed', {
        id: advisory.id,
        severity: advisory.severity,
        source: advisory.source,
      });
      await raiseDisclosureAlert(advisory);
      summary.alertsRaised += 1;
    }
  }

  return summary;
}

export function startDisclosureFeedMonitor(
  intervalMs: number = parsePositiveInt(process.env.DISCLOSURE_FEED_SCAN_INTERVAL_MS, DEFAULT_DISCLOSURE_SCAN_INTERVAL_MS),
): void {
  logger.info(`[DisclosureFeed] Starting disclosure-feed monitor (${Math.round(intervalMs / 1000)}s interval)`);
  scheduleJob('DisclosureFeedMonitor', async () => { await runDisclosureFeedScan(); }, {
    intervalMs,
    initialDelayMs: 2 * 60_000, // let collectors settle before the first scan
  });
}

export function stopDisclosureFeedMonitor(): void {
  // Timers are cleared centrally by stopAllManagedJobs() (#375); nothing
  // module-local to release.
}
