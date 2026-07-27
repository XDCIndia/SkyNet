/**
 * Issue #687 — Threat-intel feed integration.
 *
 * Matches infrastructure SkyNet already observes (peer IPs from the devp2p
 * mesh, watched contract addresses) against threat-intelligence indicators
 * of compromise (IoCs) and raises deduped alerts on hits:
 *
 *   1. Sources: a curated in-git IoC list (CURATED_THREAT_IOCS, extended in
 *      git like the client CVE registry) plus operator-configured external
 *      feeds. External feeds come from THREAT_INTEL_FEEDS (env allowlist of
 *      CURATED_THREAT_FEEDS ids, e.g. "ipsum,urlhaus") and/or
 *      THREAT_INTEL_FEED_URLS (operator URLs, "url|type|format" entries).
 *      Curated feeds ship DISABLED — enabling a feed is a deliberate
 *      operator decision, and a dead feed URL must never spam alerts.
 *   2. Matching (pure, unit-tested): every indicator is normalized and
 *      validated per type (ipv4 / domain / EVM address). Observations are
 *      matched against an exact-lookup index — no fuzzy matching, a garbage
 *      feed line must fail closed (be dropped), never page operators.
 *   3. Scan job: runThreatIntelScan() fetches enabled feeds (bounded
 *      timeout, failure-tolerant), matches observations from skynet.peers
 *      (enode IPs) and skynet.contract_watches (watched addresses), upserts
 *      hits into skynet.threat_intel_matches (migration 192), and raises
 *      one deduped skynet.alerts row per (ioc, observation). Stale hits
 *      (indicator no longer observed) auto-resolve.
 *   4. Surfacing: GET /api/v1/security/threat-intel exposes feed status,
 *      active matches, and the curated indicator count.
 *
 * Configuration (all optional, env-overridable):
 *   THREAT_INTEL_SCAN_INTERVAL_MS   scan interval, default 1800000 (30 min)
 *   THREAT_INTEL_FEEDS              comma-separated CURATED_THREAT_FEEDS ids to enable
 *   THREAT_INTEL_FEED_URLS          extra feeds, "url|type|format" comma-separated
 *   ENABLE_THREAT_INTEL_MONITOR     set 'false' to disable the job
 *
 * All network fetches and database writes are failure-tolerant: monitoring
 * must never take the job down, and a missing migration degrades silently.
 */

import { query, queryAll } from '@/lib/db';
import { logger } from '@/lib/logger';
import { scheduleJob } from '@/lib/job-monitor';

export const DEFAULT_SCAN_INTERVAL_MS = 30 * 60_000;
export const FEED_FETCH_TIMEOUT_MS = 10_000;
export const FEED_MAX_BYTES = 2 * 1024 * 1024; // a runaway feed must not OOM the scan

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// ─────────────────────────────────────────────────────────────
// Indicator types + validation (pure — unit-tested)
// ─────────────────────────────────────────────────────────────

export type IocType = 'ipv4' | 'domain' | 'address';

export interface ThreatIoc {
  type: IocType;
  /** Normalized indicator value (lowercased). */
  value: string;
  /** Alert severity when an observation matches. */
  severity: 'critical' | 'warning';
  /** Origin label: 'curated' or the feed id. */
  source: string;
  description?: string;
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const EVM_ADDRESS_RE = /^0x[0-9a-f]{40}$/;
// Conservative hostname: labels of alnum/hyphen separated by dots, with a TLD.
const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function isValidIpv4(value: string): boolean {
  const m = IPV4_RE.exec(value);
  if (!m) return false;
  return m.slice(1).every((octet) => Number(octet) <= 255);
}

export function isValidDomain(value: string): boolean {
  return DOMAIN_RE.test(value);
}

export function isValidEvmAddress(value: string): boolean {
  return EVM_ADDRESS_RE.test(value);
}

/**
 * Normalize and validate one indicator. Returns null for anything that does
 * not strictly validate — feed data is hostile input and fails closed.
 */
export function normalizeIoc(type: IocType, raw: string): string | null {
  const value = raw.trim().toLowerCase();
  if (value.length === 0) return null;
  switch (type) {
    case 'ipv4':
      return isValidIpv4(value) ? value : null;
    case 'domain':
      return isValidDomain(value) ? value : null;
    case 'address':
      return isValidEvmAddress(value) ? value : null;
  }
}

// ─────────────────────────────────────────────────────────────
// Feed registry + parsing (pure — unit-tested)
// ─────────────────────────────────────────────────────────────

export type FeedFormat = 'text' | 'json';

export interface ThreatFeedSource {
  id: string;
  name: string;
  url: string;
  iocType: IocType;
  format: FeedFormat;
  /**
   * Curated feeds ship disabled; operators opt in via THREAT_INTEL_FEEDS.
   * Feeds declared through THREAT_INTEL_FEED_URLS are always enabled (the
   * operator explicitly configured them).
   */
  enabledByDefault: boolean;
}

/**
 * Well-known public threat-intel feeds. All disabled by default — enabling
 * one is a deliberate operator decision (THREAT_INTEL_FEEDS=ipsum,...), and
 * a dead URL only logs, never pages.
 */
export const CURATED_THREAT_FEEDS: ThreatFeedSource[] = [
  {
    id: 'ipsum',
    name: 'stamparm/ipsum malicious IP list',
    url: 'https://raw.githubusercontent.com/stamparm/ipsum/master/ipsum.txt',
    iocType: 'ipv4',
    format: 'text',
    enabledByDefault: false,
  },
  {
    id: 'urlhaus',
    name: 'abuse.ch URLhaus malicious URL host feed',
    url: 'https://urlhaus.abuse.ch/downloads/text/',
    iocType: 'domain',
    format: 'text',
    enabledByDefault: false,
  },
  {
    id: 'openphish',
    name: 'OpenPhish phishing URL feed',
    url: 'https://openphish.com/feed.txt',
    iocType: 'domain',
    format: 'text',
    enabledByDefault: false,
  },
];

/**
 * Curated in-git indicators, extended as ecosystem incidents land (mirrors
 * the CLIENT_CVE_REGISTRY pattern in lib/client-cve-monitor). Seeded
 * conservatively — only indicators with a public, verifiable reference
 * belong here.
 */
export const CURATED_THREAT_IOCS: ThreatIoc[] = [
  {
    type: 'address',
    value: '0x0000000000000000000000000000000000000000',
    severity: 'warning',
    source: 'curated',
    description:
      'Placeholder entry kept so the curated list is never empty; the zero address can never be observed as a real counterparty.',
  },
];

/** Strip URL scheme/path, leaving a bare host for domain indicators. */
export function extractHost(value: string): string {
  const withoutScheme = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  return (withoutScheme.split(/[/:?#]/, 1)[0] ?? '').split(':')[0] ?? '';
}

/**
 * Parse a feed body into validated indicators. `text` feeds are one
 * indicator per line ('#' comments ignored); `json` feeds are an array of
 * strings or objects with a `value` field. Lines that do not validate for
 * the feed's declared type are dropped (fail closed). `domain`-typed feeds
 * additionally reduce full URLs to their host.
 */
export function parseFeedBody(feed: Pick<ThreatFeedSource, 'iocType' | 'format' | 'id'>, body: string): ThreatIoc[] {
  const iocs: ThreatIoc[] = [];
  const push = (raw: string) => {
    const candidate = feed.iocType === 'domain' ? extractHost(raw.trim()) : raw.trim();
    const value = normalizeIoc(feed.iocType, candidate);
    if (value) {
      iocs.push({ type: feed.iocType, value, severity: 'warning', source: feed.id });
    }
  };

  if (feed.format === 'text') {
    for (const line of body.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
      push(trimmed);
    }
    return iocs;
  }

  try {
    const parsed: unknown = JSON.parse(body);
    if (!Array.isArray(parsed)) return [];
    for (const item of parsed) {
      if (typeof item === 'string') push(item);
      else if (item && typeof item === 'object' && typeof (item as { value?: unknown }).value === 'string') {
        push((item as { value: string }).value);
      }
    }
  } catch {
    // Malformed JSON body — fail closed, return what we have (nothing).
  }
  return iocs;
}

/**
 * Resolve the active feed set: curated feeds enabled via THREAT_INTEL_FEEDS
 * (or enabledByDefault) plus operator URLs from THREAT_INTEL_FEED_URLS in
 * the form "url|type|format" (type: ipv4|domain|address, format: text|json;
 * both optional, defaulting to ipv4|text).
 */
export function resolveFeedSources(env: Record<string, string | undefined> = process.env): ThreatFeedSource[] {
  const enabledIds = new Set(
    (env.THREAT_INTEL_FEEDS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );
  const sources: ThreatFeedSource[] = CURATED_THREAT_FEEDS.filter(
    (f) => f.enabledByDefault || enabledIds.has(f.id),
  );

  const extraUrls = env.THREAT_INTEL_FEED_URLS ?? '';
  let index = 0;
  for (const entry of extraUrls.split(',')) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const parts = trimmed.split('|').map((s) => s.trim());
    const url = parts[0] ?? '';
    const type = parts[1] || 'ipv4';
    const format = parts[2] || 'text';
    if (!/^https:\/\//.test(url)) continue; // feeds must be fetched over TLS
    if (!['ipv4', 'domain', 'address'].includes(type)) continue;
    if (!['text', 'json'].includes(format)) continue;
    index += 1;
    sources.push({
      id: `custom-${index}`,
      name: url,
      url,
      iocType: type as IocType,
      format: format as FeedFormat,
      enabledByDefault: true,
    });
  }
  return sources;
}

// ─────────────────────────────────────────────────────────────
// Matching (pure — unit-tested)
// ─────────────────────────────────────────────────────────────

/** Exact-lookup index: "type:value" → indicator. */
export function buildIocIndex(iocs: ThreatIoc[]): Map<string, ThreatIoc> {
  const index = new Map<string, ThreatIoc>();
  for (const ioc of iocs) {
    index.set(`${ioc.type}:${ioc.value}`, ioc);
  }
  return index;
}

export type ObservationKind = 'peer_ip' | 'watched_address';

export interface Observation {
  kind: ObservationKind;
  /** Observed value: a peer IP or a watched contract address. */
  value: string;
  /** Node the observation belongs to (peer observations), null otherwise. */
  nodeId: string | null;
  /** Human label for alert messages (node name, watch label). */
  label: string;
}

export interface ThreatMatch {
  ioc: ThreatIoc;
  observation: Observation;
}

const OBSERVATION_IOC_TYPE: Record<ObservationKind, IocType> = {
  peer_ip: 'ipv4',
  watched_address: 'address',
};

/** Match observations against the indicator index (exact lookups only). */
export function matchObservations(index: Map<string, ThreatIoc>, observations: Observation[]): ThreatMatch[] {
  const matches: ThreatMatch[] = [];
  for (const observation of observations) {
    const normalized = normalizeIoc(OBSERVATION_IOC_TYPE[observation.kind], observation.value);
    if (!normalized) continue;
    const ioc = index.get(`${OBSERVATION_IOC_TYPE[observation.kind]}:${normalized}`);
    if (ioc) matches.push({ ioc, observation });
  }
  return matches;
}

/** Extract the host IP from an enode URL ("enode://pubkey@1.2.3.4:30303"). */
export function extractIpFromEnode(enode: string | null | undefined): string | null {
  if (!enode) return null;
  const at = enode.lastIndexOf('@');
  if (at < 0) return null;
  const host = (enode.slice(at + 1).split(':')[0] ?? '').trim().toLowerCase();
  return isValidIpv4(host) ? host : null;
}

// ─────────────────────────────────────────────────────────────
// Persistence + alerting
// ─────────────────────────────────────────────────────────────

export interface ThreatIntelMatchRow {
  id: string;
  ioc_type: IocType;
  ioc_value: string;
  severity: 'critical' | 'warning';
  source: string;
  description: string | null;
  observation_kind: ObservationKind;
  node_id: string | null;
  label: string;
  first_seen_at: string;
  last_seen_at: string;
  resolved_at: string | null;
}

function alertFingerprint(match: ThreatMatch): string {
  return `threat-intel-${match.ioc.type}-${match.ioc.value}-${match.observation.kind}-${match.observation.nodeId ?? 'fleet'}`;
}

export function buildThreatAlertMessage(match: ThreatMatch): string {
  const what =
    match.observation.kind === 'peer_ip'
      ? `peer IP ${match.ioc.value} observed on node "${match.observation.label}"`
      : `watched address ${match.ioc.value} ("${match.observation.label}")`;
  return (
    `Threat-intel hit: ${what} is listed by ${match.ioc.source}` +
    (match.ioc.description ? ` — ${match.ioc.description}` : '')
  );
}

async function raiseAlert(severity: 'critical' | 'warning', title: string, message: string, fingerprint: string): Promise<void> {
  await query(
    `INSERT INTO skynet.alerts
       (severity, title, message, status, fingerprint, triggered_at)
     VALUES ($1, $2, $3, 'active', $4, NOW())
     ON CONFLICT (fingerprint) DO UPDATE SET triggered_at = NOW(), status = 'active', message = EXCLUDED.message`,
    [severity, title, message, fingerprint],
  ).catch(() => {}); // alerts table may not exist yet
}

async function resolveAlert(fingerprint: string): Promise<void> {
  await query(
    `UPDATE skynet.alerts
        SET status = 'resolved', resolved_at = NOW()
      WHERE fingerprint = $1 AND status = 'active'`,
    [fingerprint],
  ).catch(() => {});
}

/** Active peer observations: IPs extracted from enode peer_ids. */
async function getPeerObservations(): Promise<Observation[]> {
  const rows = await queryAll<{ node_id: string; node_name: string; peer_id: string }>(
    `SELECT p.node_id, n.name AS node_name, p.peer_id
       FROM skynet.peers p
       LEFT JOIN skynet.nodes n ON n.id = p.node_id
      WHERE p.is_active = true`,
  );
  const observations: Observation[] = [];
  for (const row of rows) {
    const ip = extractIpFromEnode(row.peer_id);
    if (ip) {
      observations.push({ kind: 'peer_ip', value: ip, nodeId: row.node_id, label: row.node_name ?? row.node_id });
    }
  }
  return observations;
}

/** Watched-address observations from the contract watch list. */
async function getWatchedAddressObservations(): Promise<Observation[]> {
  const rows = await queryAll<{ address: string; label: string | null }>(
    `SELECT address, label
       FROM skynet.contract_watches
      WHERE is_active`,
  );
  return rows
    .map((row) => ({
      kind: 'watched_address' as const,
      value: row.address,
      nodeId: null,
      label: row.label ?? row.address,
    }))
    .filter((o) => normalizeIoc('address', o.value) !== null);
}

async function persistMatch(match: ThreatMatch): Promise<void> {
  await query(
    `INSERT INTO skynet.threat_intel_matches
       (ioc_type, ioc_value, severity, source, description, observation_kind, node_id, label, first_seen_at, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW())
     ON CONFLICT (ioc_type, ioc_value, observation_kind, node_id) DO UPDATE SET
       severity    = EXCLUDED.severity,
       source      = EXCLUDED.source,
       description = EXCLUDED.description,
       label       = EXCLUDED.label,
       last_seen_at = NOW(),
       resolved_at  = NULL`,
    [
      match.ioc.type,
      match.ioc.value,
      match.ioc.severity,
      match.ioc.source,
      match.ioc.description ?? null,
      match.observation.kind,
      match.observation.nodeId ?? '', // '' = fleet-level (keeps ON CONFLICT deterministic)
      match.observation.label,
    ],
  );
}

// ─────────────────────────────────────────────────────────────
// Feed fetching (failure-tolerant)
// ─────────────────────────────────────────────────────────────

async function fetchFeed(feed: ThreatFeedSource): Promise<ThreatIoc[]> {
  const res = await fetch(feed.url, {
    signal: AbortSignal.timeout(FEED_FETCH_TIMEOUT_MS),
    headers: { 'User-Agent': 'xdc-skynet-threat-intel/1.0' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.text()).slice(0, FEED_MAX_BYTES);
  return parseFeedBody(feed, body);
}

// ─────────────────────────────────────────────────────────────
// Job entry points
// ─────────────────────────────────────────────────────────────

export interface ThreatIntelScanSummary {
  feedsFetched: number;
  feedsFailed: number;
  iocsLoaded: number;
  observations: number;
  matches: number;
}

/**
 * One scan cycle: fetch enabled feeds, match peer/watch observations
 * against the combined indicator set, persist hits, raise/resolve alerts.
 * Never throws — a feed outage or DB hiccup must not take the job down.
 */
export async function runThreatIntelScan(): Promise<ThreatIntelScanSummary> {
  const summary: ThreatIntelScanSummary = {
    feedsFetched: 0,
    feedsFailed: 0,
    iocsLoaded: 0,
    observations: 0,
    matches: 0,
  };

  // 1. Indicators: curated list plus enabled external feeds.
  const iocs: ThreatIoc[] = [...CURATED_THREAT_IOCS];
  for (const feed of resolveFeedSources()) {
    try {
      iocs.push(...await fetchFeed(feed));
      summary.feedsFetched += 1;
    } catch (err: any) {
      summary.feedsFailed += 1;
      logger.warn('[ThreatIntel] Feed fetch failed', {
        feed: feed.id,
        url: feed.url,
        message: err?.message ?? String(err),
      });
    }
  }
  summary.iocsLoaded = iocs.length;

  // 2. Observations (tolerant: peers / contract_watches may not exist yet).
  let observations: Observation[] = [];
  try {
    observations = await getPeerObservations();
  } catch (err: any) {
    if (!err?.message?.includes('does not exist')) {
      logger.error('[ThreatIntel] Failed to read peers', { message: err?.message ?? String(err) });
    }
  }
  try {
    observations = observations.concat(await getWatchedAddressObservations());
  } catch (err: any) {
    if (!err?.message?.includes('does not exist')) {
      logger.error('[ThreatIntel] Failed to read contract watches', { message: err?.message ?? String(err) });
    }
  }
  summary.observations = observations.length;

  // 3. Match + persist + alert.
  const matches = matchObservations(buildIocIndex(iocs), observations);
  summary.matches = matches.length;

  let storageReady = true;
  for (const match of matches) {
    logger.warn('[ThreatIntel] Indicator matched', {
      type: match.ioc.type,
      value: match.ioc.value,
      source: match.ioc.source,
      kind: match.observation.kind,
      label: match.observation.label,
    });
    try {
      await persistMatch(match);
    } catch (err: any) {
      if (err?.message?.includes('does not exist')) {
        storageReady = false; // migration 192 not applied — keep alerting
      } else {
        logger.error('[ThreatIntel] Failed to persist match', { message: err?.message ?? String(err) });
      }
    }
    await raiseAlert(
      match.ioc.severity,
      `Threat-intel hit: ${match.ioc.type} ${match.ioc.value} (${match.observation.label})`,
      buildThreatAlertMessage(match),
      alertFingerprint(match),
    );
  }

  // 4. Resolve stored matches no longer observed (indicator delisted or
  //    peer gone). Only when the matches table exists.
  if (storageReady) {
    try {
      const activeFingerprints = new Set(matches.map((m) => alertFingerprint(m)));
      const activeRows = await queryAll<{ id: string; ioc_type: IocType; ioc_value: string; observation_kind: ObservationKind; node_id: string | null }>(
        `SELECT id, ioc_type, ioc_value, observation_kind, node_id
           FROM skynet.threat_intel_matches
          WHERE resolved_at IS NULL`,
      );
      for (const row of activeRows) {
        const fingerprint = `threat-intel-${row.ioc_type}-${row.ioc_value}-${row.observation_kind}-${row.node_id === '' ? 'fleet' : row.node_id}`;
        if (activeFingerprints.has(fingerprint)) continue;
        await query(
          `UPDATE skynet.threat_intel_matches SET resolved_at = NOW() WHERE id = $1`,
          [row.id],
        );
        await resolveAlert(fingerprint);
      }
    } catch (err: any) {
      if (!err?.message?.includes('does not exist')) {
        logger.error('[ThreatIntel] Failed to sweep stale matches', { message: err?.message ?? String(err) });
      }
    }
  }

  return summary;
}

/**
 * Read stored matches for the API/UI. `storageReady` is false when
 * migration 192 has not been applied yet (mirrors getClientCveFlags).
 */
export async function getThreatIntelMatches(options: {
  activeOnly?: boolean;
  limit?: number;
} = {}): Promise<{ rows: ThreatIntelMatchRow[]; storageReady: boolean }> {
  const activeOnly = options.activeOnly !== false;
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000);
  try {
    const rows = await queryAll<ThreatIntelMatchRow>(
      `SELECT id, ioc_type, ioc_value, severity, source, description,
              observation_kind, NULLIF(node_id, '') AS node_id, label,
              first_seen_at, last_seen_at, resolved_at
         FROM skynet.threat_intel_matches
        ${activeOnly ? 'WHERE resolved_at IS NULL' : ''}
        ORDER BY last_seen_at DESC
        LIMIT $1`,
      [limit],
    );
    return { rows, storageReady: true };
  } catch (err: any) {
    if (!err?.message?.includes('does not exist')) throw err;
    return { rows: [], storageReady: false };
  }
}

export function startThreatIntelMonitor(
  intervalMs: number = parsePositiveInt(process.env.THREAT_INTEL_SCAN_INTERVAL_MS, DEFAULT_SCAN_INTERVAL_MS),
): void {
  logger.info(`[ThreatIntel] Starting threat-intel monitor (${Math.round(intervalMs / 1000)}s interval)`);
  scheduleJob('ThreatIntelMonitor', async () => { await runThreatIntelScan(); }, {
    intervalMs,
    initialDelayMs: 2 * 60_000, // let collectors settle before the first scan
  });
}

export function stopThreatIntelMonitor(): void {
  // Timers are cleared centrally by stopAllManagedJobs() (#375); nothing
  // module-local to release.
}
