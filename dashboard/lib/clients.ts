/**
 * Client identity parsing + diversity aggregation.
 *
 * Client version strings arrive in geth `name/identity/version/os/runtime`
 * form with a lot of variance across implementations:
 *   XDC/anilchinchawale-MasterNode-01/v2.7.1-stable-0648a96a/darwin-arm64/go1.24.5
 *   besu/v00.0-develop-xxxxxxxx/osx-aarch_64/openjdk-java-21
 *   erigon/3.5.2/darwin-arm64/go1.25.7
 *   reth/v0.3.1
 *   xOne/v1.2.0/linux-amd64/go1.22.2
 * parseClient() extracts a stable grouping key, a display name and the
 * version token so tables can show "Besu v0.3.1" and the diversity panel can
 * count clients ethernodes.org-style.
 */

export interface ParsedClient {
  /** Lowercase stable grouping key: 'xdc', 'geth', 'besu', 'erigon', ... */
  key: string;
  /** Human display name: 'XDC', 'Geth', 'Besu', ... */
  name: string;
  /** Normalized version token ('v2.7.1-stable-…') or null when unknown. */
  version: string | null;
}

const DISPLAY_NAMES: Record<string, string> = {
  xdc: 'XDC',
  oldxdc: 'XDC',
  geth: 'Geth',
  besu: 'Besu',
  erigon: 'Erigon',
  reth: 'Reth',
  nethermind: 'Nethermind',
  xone: 'xOne',
};

function normalizeKey(raw: string): string {
  const k = raw.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (k === 'oldxdc') return 'xdc';
  return k;
}

/**
 * Both XDC go clients report token0 "XDC": the classic v2.x node and the
 * modern GP5 geth fork. Tell them apart by the fork markers: the modern fork
 * carries "geth" in its identity token (e.g. "ModernGeth-05") and/or an
 * "-xdc.N" suffix in its version (e.g. "v1.17.4-xdc.7-…").
 */
function keyFromVersionTokens(tokens: string[]): string {
  const first = tokens[0];
  if (first == null) return 'unknown';
  const key = normalizeKey(first);
  if (key === 'xdc') {
    const rest = tokens.slice(1).join('/');
    if (/geth/i.test(rest) || /-xdc\./i.test(rest)) return 'geth';
  }
  return key;
}

function displayName(key: string, fallbackToken: string): string {
  return DISPLAY_NAMES[key] ?? (fallbackToken || key || 'Unknown');
}

/** First token that looks like a version: `v1.2.3…` or bare `3.5.2…`. */
function extractVersion(tokens: string[]): string | null {
  for (const t of tokens) {
    if (/^v\d+\.\d+/.test(t)) return t;
    if (/^\d+\.\d+/.test(t)) return `v${t}`;
  }
  return null;
}

/**
 * Parse a client identity. `clientVersion` is the raw version string reported
 * by the client (web3_clientVersion / ethstats hello); `clientType` is the
 * explicit type when the caller has one (localnet config, ethstats ingest) —
 * it wins for grouping because e.g. the modern XDC geth fork also reports a
 * version string starting with "XDC/…".
 */
export function parseClient(
  clientVersion: string | null | undefined,
  clientType?: string | null
): ParsedClient {
  const raw = (clientVersion ?? '').trim();
  const tokens = raw.length > 0 ? raw.split('/').filter(Boolean) : [];
  const version = tokens.length > 0 ? extractVersion(tokens.slice(1)) : null;
  const versionKey = tokens.length > 0 ? keyFromVersionTokens(tokens) : null;

  // clientType wins only when it is specific. Ethstats ingest uses 'geth' as
  // the catch-all for unrecognized clients (oldxdc, besu and xone all arrive
  // as 'geth'), so a 'geth' clientType yields to whatever the version string
  // itself says.
  if (clientType && clientType.trim().length > 0) {
    const key = normalizeKey(clientType);
    if (key !== 'geth' || versionKey == null || versionKey === 'unknown') {
      return { key, name: displayName(key, clientType.trim()), version };
    }
  }

  if (versionKey != null && versionKey !== 'unknown') {
    return { key: versionKey, name: displayName(versionKey, tokens[0] ?? ''), version };
  }

  if (clientType && clientType.trim().length > 0) {
    const key = normalizeKey(clientType);
    return { key, name: displayName(key, clientType.trim()), version };
  }

  return { key: 'unknown', name: 'Unknown', version: null };
}

/**
 * Per-client accent colors + lettermark glyphs (issue #870).
 *
 * No third-party client logos are embedded anywhere in this app: they are
 * trademarked marks we have no way to verify a usage licence for from this
 * environment (no network access), so every client — known or newly-arrived
 * — gets a neutral single-glyph lettermark instead of a copied brand logo.
 * See PR #870 for the per-asset provenance note.
 *
 * Colors are CSS custom-property references (var(--token)), never literal
 * hex, so they pass the no-hardcoded-hex lint gate and stay theme-aware.
 */
const CLIENT_ACCENT_COLORS: Record<string, string> = {
  xdc: 'var(--accent-blue)',
  geth: 'var(--purple)',
  besu: 'var(--warning)',
  erigon: 'var(--orange)',
  reth: 'var(--success)',
  nethermind: 'var(--pink)',
  xone: 'var(--cyan)',
  // Neutral, not part of the rotating fallback palette below — the unknown
  // bucket should always read as "no data", not as if it were a real client.
  unknown: 'var(--text-muted)',
};

/** Stable-by-rank colors for client keys with no fixed accent above. */
const CLIENT_ACCENT_FALLBACKS = ['var(--critical)', 'var(--accent-blue-light)'];

/**
 * Accent color for a client key. `rank` (0-based position in a
 * count-sorted group list) keeps an unrecognized client's color stable
 * across a single render even though it has no fixed assignment.
 */
export function clientAccentColor(key: string, rank = 0): string {
  return CLIENT_ACCENT_COLORS[key] ?? CLIENT_ACCENT_FALLBACKS[rank % CLIENT_ACCENT_FALLBACKS.length] ?? 'var(--critical)';
}

/**
 * Single-glyph lettermark for a client's neutral avatar mark. `unknown`
 * always renders '?' regardless of its display name (so it can never be
 * confused with a real client whose name happens to start with "U"); any
 * other key — including ones this app has never seen before, since client
 * types arrive dynamically from node telemetry — uses the first letter of
 * its display name, falling back to '?' if the name is empty.
 */
export function clientMarkGlyph(key: string, name: string): string {
  if (key === 'unknown') return '?';
  const label = name.trim();
  return label.length > 0 ? label.charAt(0).toUpperCase() : '?';
}

export interface ClientDiversityEntry {
  /** Raw client type (may be null — falls back to parsing clientVersion). */
  clientType: string | null;
  /** Raw client version string. */
  clientVersion: string | null;
}

export interface ClientDiversityGroup {
  key: string;
  name: string;
  count: number;
  /** Share of all counted nodes, 0–100, one decimal. */
  pct: number;
  /** Version breakdown, most common first: [{version, count}]. */
  versions: Array<{ version: string; count: number }>;
}

/**
 * Aggregate per-client counts + version breakdown from a node list.
 * Groups are sorted by count descending; versions likewise.
 */
export function aggregateClientDiversity(
  entries: ClientDiversityEntry[]
): ClientDiversityGroup[] {
  const groups = new Map<
    string,
    { name: string; count: number; versions: Map<string, number> }
  >();

  for (const e of entries) {
    const parsed = parseClient(e.clientVersion, e.clientType);
    let g = groups.get(parsed.key);
    if (!g) {
      g = { name: parsed.name, count: 0, versions: new Map() };
      groups.set(parsed.key, g);
    }
    g.count += 1;
    const v = parsed.version ?? 'unknown';
    g.versions.set(v, (g.versions.get(v) ?? 0) + 1);
  }

  const total = entries.length;
  return Array.from(groups.entries())
    .map(([key, g]) => ({
      key,
      name: g.name,
      count: g.count,
      pct: total > 0 ? Math.round((g.count / total) * 1000) / 10 : 0,
      versions: Array.from(g.versions.entries())
        .map(([version, count]) => ({ version, count }))
        .sort((a, b) => b.count - a.count || a.version.localeCompare(b.version)),
    }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * Share (0–100) above which a single client is a superminority risk: more
 * than two thirds of the fleet runs it, so a bug in that client can halt the
 * chain or finalize an invalid one (issue #476).
 */
export const SUPERMINORITY_THRESHOLD_PCT = 66;

export interface SuperminorityRisk {
  key: string;
  name: string;
  count: number;
  pct: number;
}

/**
 * Return the dominant client when it exceeds the superminority threshold,
 * else null. `groups` is the aggregateClientDiversity output (sorted by count
 * descending), so the first match is the largest offender. Exactly at the
 * threshold does NOT trigger — the risk is strictly greater than ⅔.
 */
export function findSuperminorityRisk(
  groups: ClientDiversityGroup[],
  thresholdPct: number = SUPERMINORITY_THRESHOLD_PCT
): SuperminorityRisk | null {
  const top = groups.find(g => g.pct > thresholdPct);
  if (!top) return null;
  return { key: top.key, name: top.name, count: top.count, pct: top.pct };
}
