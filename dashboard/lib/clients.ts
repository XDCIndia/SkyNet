/**
 * Client identity parsing + diversity aggregation.
 *
 * Client version strings arrive in geth `name/identity/version/os/runtime`
 * form with a lot of variance across implementations:
 *   XDC/anilchinchawale-MasterNode-01/v2.7.1-stable-0648a96a/darwin-arm64/go1.24.5
 *   besu/v00.0-develop-xxxxxxxx/osx-aarch_64/openjdk-java-21
 *   erigon/3.5.2/darwin-arm64/go1.25.7
 *   reth/v0.3.1
 *   xOne/v1.2.0/linux-amd64/go1.22.2          (xOneGo)
 *   xOne/v0.1.0-46e87696-12112026/linux-x86_64/rustc1.94.0   (xOne Rust, key 'xone-rs')
 *   xOneTS/v0.1.0-7769e7ec-12112026/linux-x86_64/bun1.4.0    (xOne TypeScript, key 'xone-ts')
 *   xOneC/v0.1.0-3331a4fb-13112026/linux-x86_64/clang22.1.8  (xOne C++, key 'xone-c')
 *   xOnePy/v0.1.0-c9507642-13112026/linux-x86_64/cpython3.13.12 (xOne Python, key 'xone-py')
 * parseClient() extracts a stable grouping key, a display name and the
 * version token so tables can show "Besu v0.3.1" and the diversity panel can
 * count clients ethernodes.org-style.
 */

import { measuredValue, unmeasured, type Measured } from './measured-contract';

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
  'xone-rs': 'xOne (Rust)',
  'xone-ts': 'xOne (TS)',
  'xone-c': 'xOne (C++)',
  'xone-py': 'xOne (Py)',
};

function normalizeKey(raw: string): string {
  const k = raw.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  if (k === 'oldxdc') return 'xdc';
  if (k === 'xoners') return 'xone-rs'; // client_type 'xone-rs' (hyphen stripped above)
  if (k === 'xonets') return 'xone-ts'; // version token 'xOneTS' or client_type 'xone-ts'
  if (k === 'xonec') return 'xone-c'; // version token 'xOneC' or client_type 'xone-c'
  if (k === 'xonepy') return 'xone-py'; // version token 'xOnePy' or client_type 'xone-py'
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
  // xOne (Rust) and xOneGo both report "xOne/<ver>/<os-arch>/<runtime>"; the
  // Rust build's runtime token is "rustc<ver>", xOneGo's is "go<ver>".
  if (key === 'xone' && /(^|\/)rustc/i.test(tokens.slice(1).join('/'))) return 'xone-rs';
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

export interface ClientBuild {
  /** Release tag incl. any suffix, e.g. "v1.17.8-xdc.14". */
  tag: string;
  /** Short git commit when the version string carries one, else null. */
  commit: string | null;
  /** tag + commit, e.g. "v1.17.8-xdc.14-eb5464a0" — the node version label (#1192 G4). */
  label: string;
}

/**
 * Build tag + commit from a raw client_version such as
 * `XDC/v1.17.8-xdc.14-eb5464a0/linux-amd64/go1.25`. This — never the ethstats
 * node name, which is display-only and goes stale — is the version label.
 * null when the string carries no parseable version.
 */
export function parseClientBuild(clientVersion: string | null | undefined): ClientBuild | null {
  const token = parseClient(clientVersion, null).version;
  if (!token) return null;
  // GP5 builds from build/ci.go append the build date: v1.17.10-xdc.28-ca253365-20261125 (#1298).
  const m = /^(v\d+\.\d+\.\d+(?:-[^/]+?)?)-([0-9a-f]{7,40})(?:-\d{8})?$/.exec(token);
  return m ? { tag: m[1]!, commit: m[2]!, label: token } : { tag: token, commit: null, label: token };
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
  'xone-rs': 'var(--lime)',
  'xone-ts': 'var(--indigo)',
  'xone-c': 'var(--teal)',
  'xone-py': 'var(--yellow)',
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
 *
 * This is now the FALLBACK mark (issue #913 phase 4 superseded #870's
 * "no third-party logos" call for the five known execution clients — see
 * CLIENT_MARK_IMAGES below and components/clients/BesuMark.tsx): any client
 * key without a real mark still gets this glyph, so an unrecognized/novel
 * `client_type` never renders a broken image.
 */
export function clientMarkGlyph(key: string, name: string): string {
  if (key === 'unknown') return '?';
  const label = name.trim();
  return label.length > 0 ? label.charAt(0).toUpperCase() : '?';
}

/**
 * Real per-client marks (#913 phase 4). The owner explicitly overrode
 * #870's "no third-party logo, no verifiable licence" call for this epic —
 * see issue #913's phase-4 section — so five of the fleet's known execution
 * clients get their own published mark instead of the neutral lettermark.
 * Every other client key — the 'unknown' bucket, the legacy 'xdc' client,
 * xOne ('xone': it IS in KNOWN_CLIENT_KEYS below for coverage purposes, but
 * no public brand asset for it could be found/verified, so it deliberately
 * keeps the glyph rather than a fabricated logo — see KNOWN_CLIENT_KEYS'
 * doc comment), and any client_type this app has never seen — is untouched
 * and keeps clientMarkGlyph() — never fabricate a mark for a client with no
 * real asset behind it.
 *
 * Local assets only: no CDN, no remote fetch, nothing under an external
 * `<img src>`. Four are PNG files committed under public/client-marks/,
 * cropped/resized (never redrawn) from each project's own published brand
 * asset; Besu's is inline SVG (components/clients/BesuMark.tsx) sourced from
 * Hyperledger's own vector favicon. Provenance, one line per asset:
 *
 *   - geth.png       — https://geth.ethereum.org/images/metadata-gopher.png
 *                      (go-ethereum's own "go-ethereum" mecha-gopher social
 *                      card, cropped to the head/mark, resized to 96x96)
 *   - erigon.png     — https://erigon.tech/logo-icon.png (erigon.tech's own
 *                      site icon mark, resized to 96x96)
 *   - reth.png       — https://reth.rs/logo.png (reth.rs's own badge artwork,
 *                      cropped to the crab mark, resized ~2x for clarity)
 *   - nethermind.png — Nethermind's own marketing-site icon asset
 *                      (nethermind.io CDN "NM_Icon.png"), resized 2x with a
 *                      point filter to stay crisp at native resolution
 *   - Besu           — https://besu.hyperledger.org/img/favicon.svg
 *                      (Hyperledger Besu's own vector favicon, path data
 *                      unmodified; brand teal #20a1a1 lifted from
 *                      https://besu.hyperledger.org/img/logo.svg)
 *
 * All five were fetched directly from each project's own site/repo — not
 * redrawn approximations — during this change (2026-07-31).
 */
export interface ClientMarkImage {
  /** Local path under public/ — never an absolute/external URL. */
  src: string;
  width: number;
  height: number;
}

const CLIENT_MARK_IMAGES: Record<string, ClientMarkImage> = {
  geth: { src: '/client-marks/geth.png', width: 96, height: 96 },
  erigon: { src: '/client-marks/erigon.png', width: 96, height: 96 },
  reth: { src: '/client-marks/reth.png', width: 128, height: 108 },
  nethermind: { src: '/client-marks/nethermind.png', width: 64, height: 64 },
};

/**
 * The real mark image for a known client key, or null when this client has
 * no local asset (falls back to clientMarkGlyph — see ClientLogo.tsx).
 * Besu is deliberately absent here: its mark is inline SVG, rendered
 * directly by ClientLogo.tsx via BesuMark, not an image file.
 */
export function clientMarkImage(key: string): ClientMarkImage | null {
  return CLIENT_MARK_IMAGES[key] ?? null;
}

/** Client keys whose real mark is Besu's inline SVG rather than an image file. */
export const CLIENT_SVG_MARK_KEYS: readonly string[] = ['besu'];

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

/**
 * The client implementations expected in XDC's fleet: the five execution
 * clients the multi-client fleet is designed to run (issue #909 — geth,
 * erigon, reth, besu, nethermind) plus xOne (#913 phase 4 — see below).
 *
 * This is NOT an admission allowlist: chain and client admission are both
 * deliberately dynamic (#826), so a client_type this app has never seen
 * still parses (parseClient), colors (clientAccentColor) and lettermarks
 * (clientMarkGlyph) normally, and a novel client that DOES have nodes on a
 * chain shows up as present in aggregateClientDiversity() regardless of
 * whether its key is listed here.
 *
 * This list exists for exactly one purpose: computeClientCoverage() below
 * needs an a-priori idea of "what clients could be running" to ever say a
 * client is missing. Telemetry only ever reports what IS deployed — there is
 * no signal at all for a client that was never deployed anywhere, so
 * "besu has never run in this fleet" can only be known by checking recent
 * telemetry for besu against a list of clients we expect to care about, not
 * by inferring it from data that (by definition) doesn't exist.
 *
 * xOne ('xone') is included (#913 phase 4, prompted by /stats?net=747):
 * it is one of the fleet's deployed client implementations, observed on
 * chains 5151/20931/34093 today, and the owner's ask is precisely that a
 * chain lacking it — e.g. 747 — should be able to say so ("xOne: not yet
 * deployed here") instead of xOne being unrepresentable as absent because
 * nothing ever named it as expected.
 *
 * The legacy 'xdc' client (the original XDC v2.x node, still deployed
 * alongside the modern fork — see parseClient()'s oldxdc handling) is
 * deliberately EXCLUDED, and this is a distinct judgment from xOne's
 * inclusion, not an oversight: 'xdc' is observed on 8+ live chains
 * including mainnet and Apothem, which are actively migrating OFF it, not
 * failing to deploy it. Adding it here would render "XDC — not yet
 * deployed" on the two chains where that is actively false. Being
 * observed-but-not-expected is the correct state for a legacy client a
 * network is retiring, so it stays off this list.
 */
export const KNOWN_CLIENT_KEYS: readonly string[] = ['besu', 'erigon', 'geth', 'nethermind', 'reth', 'xone', 'xone-rs', 'xone-ts', 'xone-c', 'xone-py'];

export type ClientCoverageState = 'present' | 'absent-elsewhere' | 'absent-fleet';

export interface ClientCoverageEntry {
  key: string;
  name: string;
  state: ClientCoverageState;
  /**
   * Node count + share for this scope. `measured: true` only in the
   * 'present' state — there is nothing to measure for a client with zero
   * nodes here (#909's hard requirement: no fabricated sync value for an
   * absent client). The `reason` on the unmeasured branches doubles as the
   * user-facing distinction between the two absent cases.
   */
  presence: Measured<{ count: number; pct: number }>;
}

/**
 * Per-network client coverage (#909): which known client implementations
 * are present on this chain, and — for the ones that aren't — whether they
 * are running elsewhere in the fleet ("not yet syncing here") or nowhere at
 * all ("not deployed in this fleet"). Collapsing those two into one generic
 * "missing" bucket would tell a viewer that a client with zero nodes
 * anywhere, ever, is merely mid-rollout on this chain, which is false.
 *
 * `chainGroups` and `fleetGroups` are both `aggregateClientDiversity()`
 * output — `chainGroups` scoped to the network being viewed, `fleetGroups`
 * across the whole (already staleness-filtered, #878) fleet. Passing the
 * same value for both (e.g. an "All networks" view) degenerates correctly:
 * every known client is either present or absent-fleet, never
 * absent-elsewhere, since there is no "elsewhere" left to be present in.
 *
 * A client present on this chain but not in `knownKeys` (a novel
 * `client_type`, #826) still appears, in the 'present' state — the union of
 * `knownKeys` and `chainGroups`' own keys is what gets ranked, not
 * `knownKeys` alone.
 */
export function computeClientCoverage(
  chainGroups: ClientDiversityGroup[],
  fleetGroups: ClientDiversityGroup[],
  knownKeys: readonly string[] = KNOWN_CLIENT_KEYS
): ClientCoverageEntry[] {
  const chainByKey = new Map(chainGroups.map(g => [g.key, g]));
  const fleetKeys = new Set(fleetGroups.map(g => g.key));
  const allKeys = new Set<string>([...knownKeys, ...chainGroups.map(g => g.key)]);

  const entries: ClientCoverageEntry[] = Array.from(allKeys).map((key) => {
    const present = chainByKey.get(key);
    if (present) {
      return {
        key,
        name: present.name,
        state: 'present',
        presence: measuredValue({ count: present.count, pct: present.pct }),
      };
    }

    const name = parseClient(null, key).name;
    const onFleet = fleetKeys.has(key);
    return {
      key,
      name,
      state: onFleet ? 'absent-elsewhere' : 'absent-fleet',
      presence: unmeasured<{ count: number; pct: number }>(
        onFleet
          ? `${name} is running on other networks but has no recent node on this one — not yet syncing here.`
          : `${name} has no recent node anywhere in this fleet — not deployed on any network.`
      ),
    };
  });

  const stateRank = (s: ClientCoverageState): number =>
    s === 'present' ? 0 : s === 'absent-elsewhere' ? 1 : 2;

  return entries.sort((a, b) => {
    const rankDiff = stateRank(a.state) - stateRank(b.state);
    if (rankDiff !== 0) return rankDiff;
    if (a.state === 'present' && a.presence.measured && b.presence.measured) {
      const countDiff = b.presence.value.count - a.presence.value.count;
      if (countDiff !== 0) return countDiff;
    }
    return a.name.localeCompare(b.name);
  });
}
