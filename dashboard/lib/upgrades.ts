/**
 * Issue #502 — Protocol-upgrade event helpers (Metrika-style).
 *
 * Pure functions only — no DB/RPC access — so the version-comparison,
 * epoch-math, and validator-set-diff logic is unit-testable with fixtures.
 *
 * Node-reported strings (client_version, protocol_version) are hostile
 * input: everything here parses defensively via regex and never throws.
 */

/** XDC XDPoS epoch length in blocks (matches /api/v1/consensus/epoch-status). */
export const EPOCH_LENGTH = 900;

/** Assumed block time when no samples are available. */
export const DEFAULT_BLOCK_TIME_SECONDS = 2;

export interface ParsedClientVersion {
  client: string;
  version: string; // normalized, e.g. "2.6.8"
  major: number;
  minor: number;
  patch: number;
}

/**
 * Parse a node-reported client string into (client, semver-ish version).
 *
 * Handles the shapes seen in the wild:
 *   "XDC/v2.6.8-stable/linux-amd64/go1.21.5" → { client: "XDC", version: "2.6.8" }
 *   "v2.4.0"                                 → { client: "",    version: "2.4.0" }
 *   "Geth/v1.10.26-stable"                   → { client: "Geth", version: "1.10.26" }
 *
 * Returns null for anything without a plausible X.Y[.Z] token.
 */
export function parseClientVersion(raw: unknown): ParsedClientVersion | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 200) return null;

  const slashSplit = raw.split('/');
  const client = slashSplit.length > 1 ? (slashSplit[0] ?? '').trim().slice(0, 50) : '';

  // First X.Y or X.Y.Z token anywhere in the string; optional leading "v".
  const m = raw.match(/v?(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return null;

  const major = parseInt(m[1] ?? '', 10);
  const minor = parseInt(m[2] ?? '', 10);
  const patch = m[3] !== undefined ? parseInt(m[3], 10) : 0;
  if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return null;

  return { client, version: `${major}.${minor}.${patch}`, major, minor, patch };
}

/**
 * Compare two semver-ish version strings.
 * Returns -1/0/1 (a < b / a == b / a > b), or null if either is unparseable.
 */
export function compareVersions(a: unknown, b: unknown): number | null {
  const pa = parseClientVersion(a);
  const pb = parseClientVersion(b);
  if (!pa || !pb) return null;
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (pa[key] !== pb[key]) return pa[key] < pb[key] ? -1 : 1;
  }
  return 0;
}

/**
 * True when `version` >= `minVersion`. Unparseable input → false
 * (fail closed: an unknown version must not count as upgrade-ready).
 */
export function isVersionAtLeast(version: unknown, minVersion: unknown): boolean {
  const cmp = compareVersions(version, minVersion);
  return cmp !== null && cmp >= 0;
}

/** Epoch number containing a block (epoch e covers [e*900, e*900+899]). */
export function epochForBlock(block: number): number {
  return Math.floor(block / EPOCH_LENGTH);
}

export interface EpochBoundary {
  epoch: number;
  startBlock: number;
  endBlock: number;
  isCurrent: boolean;
}

/**
 * The `count` most recent epoch boundary ranges, newest first.
 * Epoch e starts at the boundary block e*EPOCH_LENGTH.
 */
export function recentEpochBoundaries(currentBlock: number, count: number): EpochBoundary[] {
  const currentEpoch = epochForBlock(currentBlock);
  const out: EpochBoundary[] = [];
  for (let e = currentEpoch; e > currentEpoch - count && e >= 0; e--) {
    out.push({
      epoch: e,
      startBlock: e * EPOCH_LENGTH,
      endBlock: e * EPOCH_LENGTH + EPOCH_LENGTH - 1,
      isCurrent: e === currentEpoch,
    });
  }
  return out;
}

export interface ValidatorSetDiff {
  epoch: number;
  added: string[];
  removed: string[];
  retained: number;
  previousCount: number;
  count: number;
  changed: boolean;
}

/**
 * Diff two validator sets (address lists). Addresses are compared
 * case-insensitively; output preserves the current set's casing.
 */
export function diffValidatorSets(
  epoch: number,
  previous: string[],
  current: string[],
): ValidatorSetDiff {
  const prevSet = new Set(previous.map((a) => a.toLowerCase()));
  const currSet = new Set(current.map((a) => a.toLowerCase()));
  const added = current.filter((a) => !prevSet.has(a.toLowerCase()));
  const removed = previous.filter((a) => !currSet.has(a.toLowerCase()));
  const retained = current.length - added.length;
  return {
    epoch,
    added,
    removed,
    retained,
    previousCount: previous.length,
    count: current.length,
    changed: added.length > 0 || removed.length > 0,
  };
}

export interface NodeVersionRow {
  node_id: string;
  client_version: string | null;
}

export interface ClientAdoption {
  client: string;
  minVersion: string;
  total: number;
  ready: number;
}

export interface AdoptionReport {
  totalNodes: number;
  readyNodes: number;
  adoptionPercent: number;
  perClient: ClientAdoption[];
  /** Nodes below the required version (capped by the caller). */
  staleNodes: Array<{ nodeId: string; clientVersion: string }>;
}

/**
 * Compute adoption of `minClientVersions` (e.g. {"XDC": "v2.6.8"}) across the
 * fleet's latest client_version reports.
 *
 * A node is "ready" when its reported version is >= the minimum required for
 * its client. Nodes whose client has no entry are checked against every
 * listed minimum and count ready only if they satisfy at least one — a
 * single-client network descriptor like {"XDC": ...} is the common case.
 */
export function computeAdoption(
  nodes: NodeVersionRow[],
  minClientVersions: Record<string, string>,
  staleCap = 50,
): AdoptionReport {
  const requirements = Object.entries(minClientVersions || {}).filter(
    ([, v]) => parseClientVersion(v) !== null,
  );

  let readyNodes = 0;
  const staleNodes: Array<{ nodeId: string; clientVersion: string }> = [];
  const perClientMap = new Map<string, ClientAdoption>();

  for (const [client, minVersion] of requirements) {
    perClientMap.set(client.toLowerCase(), { client, minVersion, total: 0, ready: 0 });
  }

  for (const node of nodes) {
    const parsed = parseClientVersion(node.client_version);
    if (!parsed || requirements.length === 0) {
      if (node.client_version && staleNodes.length < staleCap) {
        staleNodes.push({ nodeId: node.node_id, clientVersion: node.client_version.slice(0, 100) });
      }
      continue;
    }

    const direct = perClientMap.get(parsed.client.toLowerCase());
    const checks = direct ? [direct] : [...perClientMap.values()];
    const ready = checks.some((c) => isVersionAtLeast(parsed.version, c.minVersion));

    if (direct) {
      direct.total += 1;
      if (ready) direct.ready += 1;
    }
    if (ready) {
      readyNodes += 1;
    } else if (staleNodes.length < staleCap) {
      staleNodes.push({ nodeId: node.node_id, clientVersion: (node.client_version ?? '').slice(0, 100) });
    }
  }

  const totalNodes = nodes.length;
  return {
    totalNodes,
    readyNodes,
    adoptionPercent: totalNodes > 0 ? Math.round((readyNodes / totalNodes) * 1000) / 10 : 0,
    perClient: [...perClientMap.values()],
    staleNodes,
  };
}

export interface UpgradeCountdown {
  blocksRemaining: number;
  secondsRemaining: number;
  reached: boolean;
  estimatedTime: string; // ISO timestamp
}

/**
 * Countdown to a target block from the current height and average block time.
 * `nowMs` is injectable for deterministic tests.
 */
export function computeCountdown(
  targetBlock: number,
  currentBlock: number,
  avgBlockTimeSeconds: number = DEFAULT_BLOCK_TIME_SECONDS,
  nowMs: number = Date.now(),
): UpgradeCountdown {
  const blocksRemaining = Math.max(0, targetBlock - currentBlock);
  const secondsRemaining = Math.round(blocksRemaining * avgBlockTimeSeconds);
  return {
    blocksRemaining,
    secondsRemaining,
    reached: currentBlock >= targetBlock,
    estimatedTime: new Date(nowMs + secondsRemaining * 1000).toISOString(),
  };
}
