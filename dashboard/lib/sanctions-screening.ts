/**
 * Issue #669 — OFAC/sanctions screening for validator and peer addresses.
 *
 * Scheduled worker cross-checking the XDC validator set (masternode
 * coinbase/owner addresses from skynet.masternode_snapshots) and known fleet
 * peer addresses (coinbases reported by active nodes in skynet.nodes)
 * against sanctions lists, with change alerting:
 *
 *   1. Lists: a curated in-git address set (CURATED_SANCTIONED_ADDRESSES,
 *      extended in git like the client CVE registry) plus operator-enabled
 *      external lists. External lists come from SANCTIONS_FEEDS (env
 *      allowlist of CURATED_SANCTIONS_FEEDS ids, e.g. "ofac-sdn") and/or
 *      SANCTIONS_LIST_URLS (operator URLs, "url|format" entries). Curated
 *      feeds ship DISABLED — enabling one is a deliberate operator decision,
 *      and a dead list URL must never spam alerts.
 *   2. Matching (pure, unit-tested): every listed address is normalized
 *      (0x/xdc prefixes, any case → lowercase 0x form) and strictly
 *      validated. Observed addresses are matched against an exact-lookup
 *      index — no fuzzy matching, a garbage list line must fail closed (be
 *      dropped), never page operators. The OFAC SDN CSV format extracts
 *      "Digital Currency Address - <CUR> <addr>" entries.
 *   3. Scan job: runSanctionsScreeningScan() fetches enabled lists (bounded
 *      timeout, failure-tolerant), matches the current validator set and
 *      fleet peer coinbases, upserts hits into
 *      skynet.sanctions_screening_matches and records a run row in
 *      skynet.sanctions_screening_runs (both migration 203). A flagged
 *      address in the validator set raises a deduped critical skynet.alerts
 *      row AND a network banner (skynet.broadcasts, migration 118); flagged
 *      peer coinbases raise a warning alert. Stale hits (address delisted or
 *      no longer observed) auto-resolve, expiring alert and banner.
 *   4. Surfacing: GET /api/v1/security/sanctions-screening exposes list
 *      status, active matches and run history; the transparency stat on the
 *      decentralization panel (last screening time, flagged count) comes
 *      from getSanctionsScreeningSummary() via /api/v1/network/decentralization.
 *
 * Configuration (all optional, env-overridable):
 *   SANCTIONS_SCREENING_INTERVAL_MS  scan interval, default 21600000 (6 h)
 *   SANCTIONS_FEEDS                  comma-separated CURATED_SANCTIONS_FEEDS ids to enable
 *   SANCTIONS_LIST_URLS              extra lists, "url|format" comma-separated
 *   ENABLE_SANCTIONS_SCREENING       set 'false' to disable the job
 *
 * Stretch scope from the issue (Chainabuse lookups) is intentionally not
 * implemented: Chainabuse has no unauthenticated public lookup API, and a
 * dead third-party dependency must never gate the core SDN cross-check.
 *
 * All network fetches and database writes are failure-tolerant: screening
 * must never take the job down, and a missing migration degrades silently.
 */

import { query, queryAll } from '@/lib/db';
import { logger } from '@/lib/logger';
import { scheduleJob } from '@/lib/job-monitor';

export const DEFAULT_SCAN_INTERVAL_MS = 6 * 60 * 60_000; // 6 h — sanctions lists move slowly
export const LIST_FETCH_TIMEOUT_MS = 15_000;
export const LIST_MAX_BYTES = 8 * 1024 * 1024; // the OFAC SDN CSV is multi-MB; a runaway list must not OOM the scan
// Masternode stake snapshots are infrequent; same freshness window as the
// decentralization index (lib/decentralization-db.ts).
const STAKE_WINDOW = '7 days';

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = parseInt(value ?? '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

// ─────────────────────────────────────────────────────────────
// Address normalization (pure — unit-tested)
// ─────────────────────────────────────────────────────────────

const EVM_ADDRESS_RE = /^0x[0-9a-f]{40}$/;

export function isValidEvmAddress(value: string): boolean {
  return EVM_ADDRESS_RE.test(value);
}

/**
 * Normalize an XDC/EVM address to the lowercase 0x form. Accepts the
 * 0x-prefixed and the XDC-native xdc-prefixed encodings in any case (the
 * xdc prefix is a display encoding of the same 20 bytes). Returns null for
 * anything that does not strictly validate — list data is hostile input and
 * fails closed.
 */
export function normalizeScreeningAddress(raw: string): string | null {
  let value = raw.trim().toLowerCase();
  if (value.startsWith('xdc')) {
    value = '0x' + value.slice(3);
  }
  return EVM_ADDRESS_RE.test(value) ? value : null;
}

// ─────────────────────────────────────────────────────────────
// List registry + parsing (pure — unit-tested)
// ─────────────────────────────────────────────────────────────

export type SanctionsListFormat = 'text' | 'json' | 'ofac-sdn-csv';

export interface SanctionsListSource {
  id: string;
  name: string;
  url: string;
  format: SanctionsListFormat;
  /**
   * Curated feeds ship disabled; operators opt in via SANCTIONS_FEEDS.
   * Lists declared through SANCTIONS_LIST_URLS are always enabled (the
   * operator explicitly configured them).
   */
  enabledByDefault: boolean;
}

export interface SanctionedAddress {
  /** Normalized lowercase 0x address. */
  address: string;
  /** Origin label: 'curated' or the list id. */
  source: string;
  /** Optional list-entry label (e.g. the SDN program/currency tag). */
  entry?: string;
}

/**
 * Well-known public sanctions lists carrying crypto addresses. All disabled
 * by default — enabling one is a deliberate operator decision
 * (SANCTIONS_FEEDS=ofac-sdn), and a dead URL only logs, never pages.
 */
export const CURATED_SANCTIONS_FEEDS: SanctionsListSource[] = [
  {
    id: 'ofac-sdn',
    name: 'OFAC SDN list (Digital Currency Address entries)',
    url: 'https://www.treasury.gov/ofac/downloads/sdn.csv',
    format: 'ofac-sdn-csv',
    enabledByDefault: false,
  },
];

/**
 * Curated in-git sanctioned addresses, extended as designations land
 * (mirrors the CURATED_THREAT_IOCS pattern in lib/threat-intel). Seeded
 * conservatively — only addresses with a public, verifiable designation
 * belong here.
 */
export const CURATED_SANCTIONED_ADDRESSES: SanctionedAddress[] = [
  {
    address: '0x0000000000000000000000000000000000000000',
    source: 'curated',
    entry:
      'Placeholder entry kept so the curated list is never empty; the zero address can never enter a validator set.',
  },
];

/** One "Digital Currency Address - ETH 0x…" entry inside an SDN row. */
const SDN_ADDRESS_RE = /Digital Currency Address - ([A-Za-z0-9]+) ((?:0x|xdc)[0-9a-fA-F]{40})/g;

/**
 * Extract EVM-shaped digital-currency addresses from an OFAC SDN CSV body.
 * SDN rows carry designations in free-text remark fields as
 * "Digital Currency Address - <CUR> <address>"; only 0x/xdc-shaped values
 * are relevant to the XDC validator set, so other currencies (BTC, XMR, …)
 * are ignored by the capture group itself. Deduped, normalized, fail closed.
 */
export function parseSdnCsvBody(source: string, body: string): SanctionedAddress[] {
  const seen = new Map<string, SanctionedAddress>();
  for (const match of body.matchAll(SDN_ADDRESS_RE)) {
    const currency = match[1];
    const address = normalizeScreeningAddress(match[2] ?? '');
    if (!address || seen.has(address)) continue;
    seen.set(address, { address, source, entry: `OFAC SDN Digital Currency Address - ${currency}` });
  }
  return Array.from(seen.values());
}

/**
 * Parse a list body into validated addresses. `text` lists are one address
 * per line ('#' comments ignored); `json` lists are an array of strings or
 * objects with an `address` (or `value`) field; `ofac-sdn-csv` delegates to
 * parseSdnCsvBody. Entries that do not validate are dropped (fail closed).
 */
export function parseListBody(
  source: Pick<SanctionsListSource, 'format' | 'id'>,
  body: string,
): SanctionedAddress[] {
  if (source.format === 'ofac-sdn-csv') {
    return parseSdnCsvBody(source.id, body);
  }

  const addresses: SanctionedAddress[] = [];
  const push = (raw: string) => {
    const address = normalizeScreeningAddress(raw);
    if (address) addresses.push({ address, source: source.id });
  };

  if (source.format === 'text') {
    for (const line of body.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
      push(trimmed);
    }
    return addresses;
  }

  try {
    const parsed: unknown = JSON.parse(body);
    if (!Array.isArray(parsed)) return [];
    for (const item of parsed) {
      if (typeof item === 'string') push(item);
      else if (item && typeof item === 'object') {
        const record = item as { address?: unknown; value?: unknown };
        if (typeof record.address === 'string') push(record.address);
        else if (typeof record.value === 'string') push(record.value);
      }
    }
  } catch {
    // Malformed JSON body — fail closed, return what we have (nothing).
  }
  return addresses;
}

/**
 * Resolve the active list set: curated feeds enabled via SANCTIONS_FEEDS
 * (or enabledByDefault) plus operator URLs from SANCTIONS_LIST_URLS in the
 * form "url|format" (format: text|json|ofac-sdn-csv, optional, default text).
 */
export function resolveListSources(env: Record<string, string | undefined> = process.env): SanctionsListSource[] {
  const enabledIds = new Set(
    (env.SANCTIONS_FEEDS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );
  const sources: SanctionsListSource[] = CURATED_SANCTIONS_FEEDS.filter(
    (f) => f.enabledByDefault || enabledIds.has(f.id),
  );

  const extraUrls = env.SANCTIONS_LIST_URLS ?? '';
  let index = 0;
  for (const entry of extraUrls.split(',')) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const parts = trimmed.split('|').map((s) => s.trim());
    const url = parts[0] ?? '';
    const format = parts[1] || 'text';
    if (!/^https:\/\//.test(url)) continue; // lists must be fetched over TLS
    if (!['text', 'json', 'ofac-sdn-csv'].includes(format)) continue;
    index += 1;
    sources.push({
      id: `custom-${index}`,
      name: url,
      url,
      format: format as SanctionsListFormat,
      enabledByDefault: true,
    });
  }
  return sources;
}

// ─────────────────────────────────────────────────────────────
// Matching (pure — unit-tested)
// ─────────────────────────────────────────────────────────────

/** Exact-lookup index: normalized address → list entry. */
export function buildAddressIndex(entries: SanctionedAddress[]): Map<string, SanctionedAddress> {
  const index = new Map<string, SanctionedAddress>();
  for (const entry of entries) {
    index.set(entry.address, entry);
  }
  return index;
}

export type SanctionsObservationKind = 'validator_coinbase' | 'validator_owner' | 'peer_coinbase';

export interface SanctionsObservation {
  kind: SanctionsObservationKind;
  /** Observed address (any accepted encoding; normalized during matching). */
  address: string;
  /** Fleet node the observation belongs to (peer observations), null otherwise. */
  nodeId: string | null;
  /** Human label for alert messages (node name, masternode label). */
  label: string;
}

export interface SanctionsMatch {
  entry: SanctionedAddress;
  observation: SanctionsObservation;
  severity: 'critical' | 'warning';
}

/**
 * A flagged address in the validator set (coinbase or owner) is a
 * critical compliance event; a flagged fleet peer coinbase is a warning.
 */
export const KIND_SEVERITY: Record<SanctionsObservationKind, 'critical' | 'warning'> = {
  validator_coinbase: 'critical',
  validator_owner: 'critical',
  peer_coinbase: 'warning',
};

/** True when the match puts a flagged address inside the validator set. */
export function isValidatorMatch(match: Pick<SanctionsMatch, 'observation'>): boolean {
  return match.observation.kind === 'validator_coinbase' || match.observation.kind === 'validator_owner';
}

/** Match observations against the list index (exact lookups only). */
export function matchObservations(
  index: Map<string, SanctionedAddress>,
  observations: SanctionsObservation[],
): SanctionsMatch[] {
  const matches: SanctionsMatch[] = [];
  for (const observation of observations) {
    const normalized = normalizeScreeningAddress(observation.address);
    if (!normalized) continue;
    const entry = index.get(normalized);
    if (entry) {
      matches.push({ entry, observation, severity: KIND_SEVERITY[observation.kind] });
    }
  }
  return matches;
}

// ─────────────────────────────────────────────────────────────
// Persistence + alerting
// ─────────────────────────────────────────────────────────────

export interface SanctionsMatchRow {
  id: string;
  address: string;
  observation_kind: SanctionsObservationKind;
  severity: 'critical' | 'warning';
  source: string;
  list_entry: string | null;
  node_id: string | null;
  label: string;
  first_seen_at: string;
  last_seen_at: string;
  resolved_at: string | null;
}

function alertFingerprint(match: SanctionsMatch): string {
  return `sanctions-${match.observation.kind}-${match.entry.address}`;
}

export function buildSanctionsAlertMessage(match: SanctionsMatch): string {
  const what =
    match.observation.kind === 'validator_coinbase'
      ? `masternode coinbase ${match.entry.address} ("${match.observation.label}")`
      : match.observation.kind === 'validator_owner'
        ? `masternode owner address ${match.entry.address} ("${match.observation.label}")`
        : `fleet peer coinbase ${match.entry.address} on node "${match.observation.label}"`;
  return (
    `Sanctions screening hit: ${what} is listed by ${match.entry.source}` +
    (match.entry.entry ? ` — ${match.entry.entry}` : '')
  );
}

/** Deterministic network-banner title for a flagged validator address. */
export function sanctionsBannerTitle(address: string): string {
  return `Sanctions alert: flagged validator ${address}`;
}

const BROADCAST_AUTHOR = 'sanctions-screening';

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

/**
 * Pin a network banner (skynet.broadcasts, migration 118 — rendered on
 * every dashboard page via BroadcastBanner) while a flagged address sits in
 * the validator set. Idempotent: one active banner per address.
 */
async function ensureValidatorBanner(match: SanctionsMatch): Promise<void> {
  const title = sanctionsBannerTitle(match.entry.address);
  try {
    const existing = await queryAll<{ id: number }>(
      `SELECT id FROM skynet.broadcasts
        WHERE created_by = $1 AND title = $2
          AND (ends_at IS NULL OR ends_at > NOW())
        LIMIT 1`,
      [BROADCAST_AUTHOR, title],
    );
    if (existing.length > 0) return;
    await query(
      `INSERT INTO skynet.broadcasts (title, body, severity, created_by)
       VALUES ($1, $2, 'critical', $3)`,
      [title, buildSanctionsAlertMessage(match), BROADCAST_AUTHOR],
    );
  } catch (err: any) {
    if (!err?.message?.includes('does not exist')) {
      logger.error('[Sanctions] Failed to publish network banner', { message: err?.message ?? String(err) });
    }
  }
}

/** Expire the network banner once the flagged address leaves the set. */
async function expireValidatorBanner(address: string): Promise<void> {
  await query(
    `UPDATE skynet.broadcasts
        SET ends_at = NOW()
      WHERE created_by = $1 AND title = $2
        AND (ends_at IS NULL OR ends_at > NOW())`,
    [BROADCAST_AUTHOR, sanctionsBannerTitle(address)],
  ).catch(() => {}); // broadcasts table may not exist yet
}

/**
 * Validator-set observations: the latest snapshot per masternode coinbase
 * (and its owner address, when distinct) within the stake window — the same
 * "current validator set" definition as the decentralization index.
 */
async function getValidatorObservations(): Promise<SanctionsObservation[]> {
  const rows = await queryAll<{ address: string; owner: string | null }>(
    `SELECT DISTINCT ON (address) address, owner
       FROM skynet.masternode_snapshots
      WHERE chain_id = 50 AND collected_at >= NOW() - INTERVAL '${STAKE_WINDOW}'
      ORDER BY address, collected_at DESC`,
  );
  const observations: SanctionsObservation[] = [];
  for (const row of rows) {
    if (normalizeScreeningAddress(row.address)) {
      observations.push({
        kind: 'validator_coinbase',
        address: row.address,
        nodeId: null,
        label: row.address,
      });
    }
    if (row.owner) {
      const owner = normalizeScreeningAddress(row.owner);
      const coinbase = normalizeScreeningAddress(row.address);
      if (owner && owner !== coinbase) {
        observations.push({
          kind: 'validator_owner',
          address: row.owner,
          nodeId: null,
          label: `owner of ${row.address}`,
        });
      }
    }
  }
  return observations;
}

/** Known peer addresses: coinbases reported by active fleet nodes. */
async function getPeerObservations(): Promise<SanctionsObservation[]> {
  const rows = await queryAll<{ id: string; name: string; coinbase: string | null }>(
    `SELECT id, name, coinbase
       FROM skynet.nodes
      WHERE is_active = true
        AND coinbase IS NOT NULL
        AND coinbase <> ''`,
  );
  return rows
    .filter((row) => normalizeScreeningAddress(row.coinbase ?? '') !== null)
    .map((row) => ({
      kind: 'peer_coinbase' as const,
      address: row.coinbase as string,
      nodeId: row.id,
      label: row.name ?? row.id,
    }));
}

async function persistMatch(match: SanctionsMatch): Promise<void> {
  await query(
    `INSERT INTO skynet.sanctions_screening_matches
       (address, observation_kind, severity, source, list_entry, node_id, label, first_seen_at, last_seen_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())
     ON CONFLICT (address, observation_kind, node_id) DO UPDATE SET
       severity    = EXCLUDED.severity,
       source      = EXCLUDED.source,
       list_entry  = EXCLUDED.list_entry,
       label       = EXCLUDED.label,
       last_seen_at = NOW(),
       resolved_at  = NULL`,
    [
      match.entry.address,
      match.observation.kind,
      match.severity,
      match.entry.source,
      match.entry.entry ?? null,
      match.observation.nodeId ?? '', // '' = fleet-level (keeps ON CONFLICT deterministic)
      match.observation.label,
    ],
  );
}

// ─────────────────────────────────────────────────────────────
// List fetching (failure-tolerant)
// ─────────────────────────────────────────────────────────────

async function fetchList(source: SanctionsListSource): Promise<SanctionedAddress[]> {
  const res = await fetch(source.url, {
    signal: AbortSignal.timeout(LIST_FETCH_TIMEOUT_MS),
    headers: { 'User-Agent': 'xdc-skynet-sanctions-screening/1.0' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.text()).slice(0, LIST_MAX_BYTES);
  return parseListBody(source, body);
}

// ─────────────────────────────────────────────────────────────
// Job entry points
// ─────────────────────────────────────────────────────────────

export interface SanctionsScreeningSummary {
  listsFetched: number;
  listsFailed: number;
  listEntries: number;
  validatorsScreened: number;
  peersScreened: number;
  matches: number;
  validatorMatches: number;
}

/**
 * One scan cycle: fetch enabled lists, match the validator set and fleet
 * peer coinbases against the combined address set, persist hits, record the
 * run, raise/resolve alerts and the network banner. Never throws — a list
 * outage or DB hiccup must not take the job down.
 */
export async function runSanctionsScreeningScan(): Promise<SanctionsScreeningSummary> {
  const startedAt = Date.now();
  const summary: SanctionsScreeningSummary = {
    listsFetched: 0,
    listsFailed: 0,
    listEntries: 0,
    validatorsScreened: 0,
    peersScreened: 0,
    matches: 0,
    validatorMatches: 0,
  };

  // 1. Lists: curated in-git set plus enabled external lists.
  const entries: SanctionedAddress[] = [...CURATED_SANCTIONED_ADDRESSES];
  for (const source of resolveListSources()) {
    try {
      entries.push(...await fetchList(source));
      summary.listsFetched += 1;
    } catch (err: any) {
      summary.listsFailed += 1;
      logger.warn('[Sanctions] List fetch failed', {
        list: source.id,
        url: source.url,
        message: err?.message ?? String(err),
      });
    }
  }
  summary.listEntries = entries.length;

  // 2. Observations (tolerant: masternode_snapshots / nodes may not exist yet).
  let validatorObservations: SanctionsObservation[] = [];
  let peerObservations: SanctionsObservation[] = [];
  try {
    validatorObservations = await getValidatorObservations();
  } catch (err: any) {
    if (!err?.message?.includes('does not exist')) {
      logger.error('[Sanctions] Failed to read masternode snapshots', { message: err?.message ?? String(err) });
    }
  }
  try {
    peerObservations = await getPeerObservations();
  } catch (err: any) {
    if (!err?.message?.includes('does not exist')) {
      logger.error('[Sanctions] Failed to read fleet nodes', { message: err?.message ?? String(err) });
    }
  }
  summary.validatorsScreened = validatorObservations.length;
  summary.peersScreened = peerObservations.length;

  // 3. Match + persist + alert (+ banner for validator-set hits).
  const matches = matchObservations(buildAddressIndex(entries), [
    ...validatorObservations,
    ...peerObservations,
  ]);
  summary.matches = matches.length;
  summary.validatorMatches = matches.filter(isValidatorMatch).length;

  let storageReady = true;
  for (const match of matches) {
    logger.warn('[Sanctions] Listed address matched', {
      address: match.entry.address,
      source: match.entry.source,
      kind: match.observation.kind,
      label: match.observation.label,
    });
    try {
      await persistMatch(match);
    } catch (err: any) {
      if (err?.message?.includes('does not exist')) {
        storageReady = false; // migration 203 not applied — keep alerting
      } else {
        logger.error('[Sanctions] Failed to persist match', { message: err?.message ?? String(err) });
      }
    }
    await raiseAlert(
      match.severity,
      `Sanctions hit: ${match.observation.kind.replace(/_/g, ' ')} ${match.entry.address}`,
      buildSanctionsAlertMessage(match),
      alertFingerprint(match),
    );
    if (isValidatorMatch(match)) {
      await ensureValidatorBanner(match);
    }
  }

  // 4. Record the run + resolve stored matches no longer observed (address
  //    delisted or left the set). Only when the migration-200 tables exist.
  if (storageReady) {
    try {
      await query(
        `INSERT INTO skynet.sanctions_screening_runs
           (duration_ms, addresses_screened, validators_screened, peers_screened,
            list_entries, lists_fetched, lists_failed, flagged_count, flagged_validator_count)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          Date.now() - startedAt,
          summary.validatorsScreened + summary.peersScreened,
          summary.validatorsScreened,
          summary.peersScreened,
          summary.listEntries,
          summary.listsFetched,
          summary.listsFailed,
          summary.matches,
          summary.validatorMatches,
        ],
      );
    } catch (err: any) {
      if (!err?.message?.includes('does not exist')) {
        logger.error('[Sanctions] Failed to record run', { message: err?.message ?? String(err) });
      }
    }

    try {
      const activeKeys = new Set(
        matches.map((m) => `${m.entry.address}:${m.observation.kind}:${m.observation.nodeId ?? ''}`),
      );
      const activeRows = await queryAll<{ id: string; address: string; observation_kind: SanctionsObservationKind; node_id: string | null }>(
        `SELECT id, address, observation_kind, node_id
           FROM skynet.sanctions_screening_matches
          WHERE resolved_at IS NULL`,
      );
      for (const row of activeRows) {
        const key = `${row.address}:${row.observation_kind}:${row.node_id ?? ''}`;
        if (activeKeys.has(key)) continue;
        await query(
          `UPDATE skynet.sanctions_screening_matches SET resolved_at = NOW() WHERE id = $1`,
          [row.id],
        );
        await resolveAlert(`sanctions-${row.observation_kind}-${row.address}`);
        if (row.observation_kind === 'validator_coinbase' || row.observation_kind === 'validator_owner') {
          await expireValidatorBanner(row.address);
        }
      }
    } catch (err: any) {
      if (!err?.message?.includes('does not exist')) {
        logger.error('[Sanctions] Failed to sweep stale matches', { message: err?.message ?? String(err) });
      }
    }
  }

  return summary;
}

/**
 * Read stored matches for the API/UI. `storageReady` is false when
 * migration 203 has not been applied yet (mirrors getThreatIntelMatches).
 */
export async function getSanctionsScreeningMatches(options: {
  activeOnly?: boolean;
  limit?: number;
} = {}): Promise<{ rows: SanctionsMatchRow[]; storageReady: boolean }> {
  const activeOnly = options.activeOnly !== false;
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 1000);
  try {
    const rows = await queryAll<SanctionsMatchRow>(
      `SELECT id, address, observation_kind, severity, source, list_entry,
              NULLIF(node_id, '') AS node_id, label,
              first_seen_at, last_seen_at, resolved_at
         FROM skynet.sanctions_screening_matches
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

/**
 * Transparency stat for the decentralization panel (#669): when the last
 * screening ran, how many addresses were checked, and how many flagged
 * addresses are currently active (total / inside the validator set). Never
 * throws — degrades to `storageReady: false` when migration 203 is missing
 * or the screening tables are unreadable.
 */
export interface SanctionsScreeningStat {
  storageReady: boolean;
  lastScreenedAt: string | null;
  addressesScreened: number | null;
  listEntries: number | null;
  flaggedActiveCount: number;
  flaggedValidatorCount: number;
}

export async function getSanctionsScreeningStat(): Promise<SanctionsScreeningStat> {
  const empty: SanctionsScreeningStat = {
    storageReady: false,
    lastScreenedAt: null,
    addressesScreened: null,
    listEntries: null,
    flaggedActiveCount: 0,
    flaggedValidatorCount: 0,
  };
  try {
    const runs = await queryAll<{
      screened_at: string;
      addresses_screened: number;
      list_entries: number;
    }>(
      `SELECT screened_at, addresses_screened, list_entries
         FROM skynet.sanctions_screening_runs
        ORDER BY screened_at DESC
        LIMIT 1`,
    );
    const flagged = await queryAll<{ total: string; validators: string }>(
      `SELECT COUNT(*)::text AS total,
              COUNT(*) FILTER (WHERE observation_kind IN ('validator_coinbase', 'validator_owner'))::text AS validators
         FROM skynet.sanctions_screening_matches
        WHERE resolved_at IS NULL`,
    );
    const lastRun = runs[0];
    return {
      storageReady: true,
      lastScreenedAt: lastRun ? new Date(lastRun.screened_at).toISOString() : null,
      addressesScreened: lastRun ? Number(lastRun.addresses_screened) : null,
      listEntries: lastRun ? Number(lastRun.list_entries) : null,
      flaggedActiveCount: Number(flagged[0]?.total ?? 0),
      flaggedValidatorCount: Number(flagged[0]?.validators ?? 0),
    };
  } catch {
    return empty; // migration 203 not applied (or tables unreadable) — degrade silently
  }
}

export function startSanctionsScreeningMonitor(
  intervalMs: number = parsePositiveInt(process.env.SANCTIONS_SCREENING_INTERVAL_MS, DEFAULT_SCAN_INTERVAL_MS),
): void {
  logger.info(`[Sanctions] Starting sanctions screening monitor (${Math.round(intervalMs / 1000)}s interval)`);
  scheduleJob('SanctionsScreeningMonitor', async () => { await runSanctionsScreeningScan(); }, {
    intervalMs,
    initialDelayMs: 3 * 60_000, // let collectors settle before the first scan
  });
}

export function stopSanctionsScreeningMonitor(): void {
  // Timers are cleared centrally by stopAllManagedJobs() (#375); nothing
  // module-local to release.
}
