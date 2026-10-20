/**
 * Client version adoption aggregation + stale-version detection (issue #490).
 *
 * Builds on the parseClient() grouping from lib/clients.ts: live fleet rows
 * (v_stats_nodes / heartbeat) are grouped per chain, per client key, and each
 * client gets a version histogram with share percentages. A version is
 * flagged `stale` when a newer version of the same client has been seen on
 * the network for at least `staleDays` days — first-seen dates come from the
 * daily client_version_snapshots rollup (migration 103), so before snapshots
 * accumulate nothing is flagged (fail-quiet, no false alarms).
 */

import { parseClient } from '@/lib/clients';
import { chainName } from '@/lib/stats-payload';

export interface AdoptionNodeInput {
  chainId: number | null;
  clientType: string | null;
  clientVersion: string | null;
}

export interface VersionAdoption {
  /** Normalized version token ('v2.7.1-stable-…') or 'unknown'. */
  version: string;
  count: number;
  /** Share of the client group, 0–100, one decimal. */
  pct: number;
  /**
   * Minor releases behind the latest version seen for this client (same
   * major). null when either version is unparseable or majors differ.
   */
  minorsBehind: number | null;
  /**
   * True when a newer version of this client has been seen on the network
   * for at least `staleDays` days (first-seen from daily snapshots).
   */
  stale: boolean;
}

export interface ClientAdoptionGroup {
  key: string;
  name: string;
  count: number;
  /** Share of the chain's counted nodes, 0–100, one decimal. */
  pct: number;
  latestVersion: string | null;
  /** Version histogram, most common first. */
  versions: VersionAdoption[];
}

export interface ChainAdoption {
  chainId: number | null;
  label: string;
  totalNodes: number;
  clients: ClientAdoptionGroup[];
}

export interface ClientAdoptionReport {
  generatedAt: string;
  staleDays: number;
  /** False when the snapshots table was unavailable — stale flags are all
   *  false in that case (no first-seen history to compare against). */
  snapshotHistory: boolean;
  chains: ChainAdoption[];
}

/** Key for the first-seen map: chain + client key + normalized version. */
export function firstSeenKey(chainId: number | null, clientKey: string, version: string): string {
  return `${chainId ?? 'null'}|${clientKey}|${version}`;
}

/**
 * Extract [major, minor, patch] from a normalized version token. Handles the
 * forms parseClient() produces: 'v2.7.1-stable-0648a96a', 'v00.0-develop-…',
 * 'v3.5.2'. Returns null for anything without a numeric major.minor prefix.
 */
export function parseVersionParts(version: string | null | undefined): [number, number, number] | null {
  if (!version) return null;
  const m = version.trim().match(/^v?(\d+)\.(\d+)(?:\.(\d+))?/i);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), m[3] != null ? Number(m[3]) : 0];
}

/**
 * Semver-ish comparison of normalized version tokens.
 * Returns negative/zero/positive, or null when either side is unparseable.
 */
export function compareVersions(a: string | null | undefined, b: string | null | undefined): number | null {
  const pa = parseVersionParts(a);
  const pb = parseVersionParts(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x - y;
  }
  return 0;
}

/**
 * Alert-engine predicate (issue #490): is `nodeVersion` at least `threshold`
 * minor releases behind `latestVersion`? A newer major always counts as
 * behind; a patch-only difference never does. Unparseable versions are
 * fail-quiet (false) — we don't page operators on garbage strings.
 */
export function isVersionMinorsBehind(
  nodeVersion: string | null | undefined,
  latestVersion: string | null | undefined,
  threshold = 2
): boolean {
  const node = parseVersionParts(nodeVersion);
  const latest = parseVersionParts(latestVersion);
  if (!node || !latest) return false;
  if (latest[0] > node[0]) return true;
  if (latest[0] < node[0]) return false;
  return latest[1] - node[1] >= Math.max(1, threshold);
}

/**
 * Releases a node is behind the latest upstream release (#1150). Only the
 * latest tag is stored, so this is an approximation: a newer major counts 1,
 * otherwise the minor gap, otherwise 1 for a patch-only gap. null when either
 * version is unparseable (unmeasured is never "behind"); 0 when current/ahead.
 */
export function releasesBehind(nodeVersion: string | null | undefined, latestTag: string | null | undefined): number | null {
  const node = parseVersionParts(nodeVersion);
  const latest = parseVersionParts(latestTag);
  if (!node || !latest) return null;
  if (latest[0] !== node[0]) return latest[0] > node[0] ? 1 : 0;
  if (latest[1] !== node[1]) return Math.max(0, latest[1] - node[1]);
  return latest[2] > node[2] ? 1 : 0;
}

/**
 * Latest version per client key across a fleet, via parseClient grouping.
 * 'unknown'/unparseable versions never win. Used by the stale-version alert
 * rule to compare a heartbeat's version against the fleet's latest seen.
 */
export function latestVersionsByKey(entries: AdoptionNodeInput[]): Map<string, string> {
  const latest = new Map<string, string>();
  for (const e of entries) {
    const parsed = parseClient(e.clientVersion, e.clientType);
    if (!parsed.version || parsed.version === 'unknown') continue;
    if (parseVersionParts(parsed.version) == null) continue;
    const current = latest.get(parsed.key);
    if (current == null || (compareVersions(parsed.version, current) ?? 0) > 0) {
      latest.set(parsed.key, parsed.version);
    }
  }
  return latest;
}

export interface BuildAdoptionOptions {
  /** Days a newer version must have been seen before older ones go stale. */
  staleDays?: number;
  /** firstSeenKey() → first day that version appeared in snapshots. */
  firstSeen?: Map<string, Date>;
  now?: Date;
}

/**
 * Aggregate live fleet rows into the per-chain, per-client adoption report.
 * Nodes with a NULL chain_id are grouped under chainId null ('Unknown
 * network') — they exist (misconfigured reporters) and hiding them would
 * silently undercount.
 */
export function buildClientAdoption(
  nodes: AdoptionNodeInput[],
  opts: BuildAdoptionOptions = {}
): ClientAdoptionReport {
  const staleDays = opts.staleDays ?? 7;
  const firstSeen = opts.firstSeen ?? new Map<string, Date>();
  const now = opts.now ?? new Date();
  const staleMs = staleDays * 24 * 60 * 60 * 1000;

  // chain → client key → { name, count, versions: Map }
  const chains = new Map<number | null, Map<string, { name: string; count: number; versions: Map<string, number> }>>();

  for (const e of nodes) {
    const parsed = parseClient(e.clientVersion, e.clientType);
    let chain = chains.get(e.chainId);
    if (!chain) {
      chain = new Map();
      chains.set(e.chainId, chain);
    }
    let g = chain.get(parsed.key);
    if (!g) {
      g = { name: parsed.name, count: 0, versions: new Map() };
      chain.set(parsed.key, g);
    }
    g.count += 1;
    const v = parsed.version ?? 'unknown';
    g.versions.set(v, (g.versions.get(v) ?? 0) + 1);
  }

  const chainReports: ChainAdoption[] = Array.from(chains.entries()).map(([chainId, clients]) => {
    const totalNodes = Array.from(clients.values()).reduce((a, g) => a + g.count, 0);

    const clientGroups: ClientAdoptionGroup[] = Array.from(clients.entries()).map(([key, g]) => {
      const versionNames = Array.from(g.versions.keys());
      // Latest parseable version in the group; 'unknown'/garbage never wins.
      let latestVersion: string | null = null;
      for (const v of versionNames) {
        if (parseVersionParts(v) == null) continue;
        if (latestVersion == null || (compareVersions(v, latestVersion) ?? 0) > 0) {
          latestVersion = v;
        }
      }

      const versions: VersionAdoption[] = Array.from(g.versions.entries())
        .map(([version, count]) => {
          const parts = parseVersionParts(version);
          const latestParts = parseVersionParts(latestVersion);
          const minorsBehind =
            parts != null && latestParts != null && parts[0] === latestParts[0]
              ? Math.max(0, latestParts[1] - parts[1])
              : null;

          // Stale = a strictly newer version of this client has been seen for
          // at least staleDays. Missing first-seen history → not stale
          // (fail-quiet until snapshots accumulate).
          let stale = false;
          if (parts != null) {
            for (const other of versionNames) {
              if (other === version) continue;
              const cmp = compareVersions(other, version);
              if (cmp == null || cmp <= 0) continue;
              const seen = firstSeen.get(firstSeenKey(chainId, key, other));
              if (seen && now.getTime() - seen.getTime() >= staleMs) {
                stale = true;
                break;
              }
            }
          }

          return {
            version,
            count,
            pct: g.count > 0 ? Math.round((count / g.count) * 1000) / 10 : 0,
            minorsBehind,
            stale,
          };
        })
        .sort((a, b) => b.count - a.count || a.version.localeCompare(b.version));

      return {
        key,
        name: g.name,
        count: g.count,
        pct: totalNodes > 0 ? Math.round((g.count / totalNodes) * 1000) / 10 : 0,
        latestVersion,
        versions,
      };
    });

    clientGroups.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

    return {
      chainId,
      label: chainId != null ? chainName(chainId) : 'Unknown network',
      totalNodes,
      clients: clientGroups,
    };
  });

  // Chains sorted by node count desc, NULL chain last.
  chainReports.sort((a, b) => {
    if (a.chainId == null) return 1;
    if (b.chainId == null) return -1;
    return b.totalNodes - a.totalNodes || a.chainId - b.chainId;
  });

  return {
    generatedAt: now.toISOString(),
    staleDays,
    snapshotHistory: firstSeen.size > 0,
    chains: chainReports,
  };
}

export interface SnapshotRow {
  chainId: number;
  clientKey: string;
  version: string;
  nodeCount: number;
  source: 'agent' | 'ethstats';
}

/**
 * Heartbeat-registered nodes carry their node UUID as `name` (the heartbeat
 * route inserts name = nodeId); ethstats-ingested nodes carry operator-set
 * names. Used to tag snapshot rows with their reporting source.
 */
const UUID_NAME_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Fold live fleet rows into snapshot rows for the daily rollup. Nodes with a
 * NULL chain_id are skipped — the unique key can't dedupe NULL chains and
 * the trend table is per-chain by definition.
 */
export function buildSnapshotRows(
  nodes: Array<AdoptionNodeInput & { name?: string | null }>
): SnapshotRow[] {
  const acc = new Map<string, SnapshotRow>();
  for (const e of nodes) {
    if (e.chainId == null) continue;
    const parsed = parseClient(e.clientVersion, e.clientType);
    const version = parsed.version ?? 'unknown';
    const source: SnapshotRow['source'] = e.name != null && UUID_NAME_RE.test(e.name) ? 'agent' : 'ethstats';
    const key = `${e.chainId}|${parsed.key}|${version}|${source}`;
    let row = acc.get(key);
    if (!row) {
      row = { chainId: e.chainId, clientKey: parsed.key, version, nodeCount: 0, source };
      acc.set(key, row);
    }
    row.nodeCount += 1;
  }
  return Array.from(acc.values()).sort(
    (a, b) => a.chainId - b.chainId || a.clientKey.localeCompare(b.clientKey) || a.version.localeCompare(b.version)
  );
}
