/**
 * Issue #706 — Public network security posture score (0–100) with tier.
 *
 * Computes a single public-facing security posture score for the whole XDC
 * network from signals SkyNet already collects:
 *
 *   1. cveExposure      — share of the fleet running client builds matched
 *                         against the CVE registry (lib/client-cve-monitor);
 *                         exploitable critical builds weigh double.
 *   2. clientDiversity  — concentration of the dominant client family
 *                         (lib/clients parseClient). A supermajority client
 *                         is a consensus-level risk, so the score degrades
 *                         linearly once one family exceeds 50% of the fleet.
 *   3. versionCurrency  — share of the fleet on the newest observed build
 *                         of its own client family (per-family, so minority
 *                         clients are not penalized against geth's version).
 *   4. configDrift      — share of the fleet currently drifted from its
 *                         declared config baseline (skynet.node_config_drift,
 *                         migration 181).
 *   5. activeAlerts     — currently active skynet.alerts; criticals cost 25
 *                         points each, warnings 5, floored at 0.
 *
 * Pure scoring functions take a PostureSignals fixture and are unit-tested
 * without a DB; the route (/api/v1/security/posture) wires the queries.
 * A signal that cannot be collected (e.g. migration 181 not applied) is
 * passed as null — its weight is redistributed across the signals that did
 * resolve, so a missing optional table never tanks the score.
 *
 * Each evaluation is snapshotted to skynet.network_security_posture
 * (migration 183) so the public endpoint can serve a score history.
 */

import { matchClientCves } from './client-cve-monitor';
import { parseClient } from './clients';
import { compareVersions } from './upgrades';

export type PostureTier = 'excellent' | 'good' | 'fair' | 'poor' | 'critical' | 'unknown';

export const POSTURE_TIERS: PostureTier[] = ['excellent', 'good', 'fair', 'poor', 'critical'];

export interface PostureWeights {
  cveExposure: number;
  clientDiversity: number;
  versionCurrency: number;
  configDrift: number;
  activeAlerts: number;
}

export const DEFAULT_POSTURE_WEIGHTS: PostureWeights = {
  cveExposure: 30,
  clientDiversity: 20,
  versionCurrency: 15,
  configDrift: 15,
  activeAlerts: 20,
};

/** Points deducted per active alert, by severity. */
export const ALERT_PENALTY_CRITICAL = 25;
export const ALERT_PENALTY_WARNING = 5;

/**
 * Raw signals gathered from the database. Any component may be null when
 * its source is unavailable (optional migration missing, query failed) —
 * the component is then excluded and its weight redistributed.
 */
export interface PostureSignals {
  /** Active fleet nodes with a recent metrics sample. */
  totalNodes: number;
  cve: { nodesAffected: number; nodesExploitable: number } | null;
  clientDiversity: { topClientKey: string; topClientSharePct: number } | null;
  versionCurrency: { latestVersion: string | null; nodesOnLatest: number } | null;
  configDrift: { nodesDrifted: number } | null;
  activeAlerts: { critical: number; warning: number } | null;
}

export interface PostureComponent {
  /** 0–100 sub-score, null when the signal was unavailable. */
  score: number | null;
  weight: number;
  available: boolean;
  /** Human-readable explanation of the deduction (or availability). */
  detail: string;
}

export interface SecurityPosture {
  /** 0–100 weighted score, null when the fleet is empty. */
  score: number | null;
  tier: PostureTier;
  totalNodes: number;
  components: Record<keyof PostureWeights, PostureComponent>;
}

export function tierForScore(score: number): PostureTier {
  if (score >= 90) return 'excellent';
  if (score >= 75) return 'good';
  if (score >= 60) return 'fair';
  if (score >= 40) return 'poor';
  return 'critical';
}

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

function pct(part: number, total: number): number {
  return total > 0 ? (part / total) * 100 : 0;
}

/** CVE exposure: affected nodes cost half, exploitable criticals cost full. */
export function scoreCveExposure(signals: PostureSignals): PostureComponent {
  const weight = DEFAULT_POSTURE_WEIGHTS.cveExposure;
  const cve = signals.cve;
  if (!cve) {
    return { score: null, weight, available: false, detail: 'CVE signal unavailable' };
  }
  // Fractions 0-1: a fully affected fleet scores 50, fully exploitable 0.
  const affectedFrac = signals.totalNodes > 0 ? cve.nodesAffected / signals.totalNodes : 0;
  const exploitableFrac = signals.totalNodes > 0 ? cve.nodesExploitable / signals.totalNodes : 0;
  const score = clampScore(100 - 50 * affectedFrac - 50 * exploitableFrac);
  const detail =
    cve.nodesAffected === 0
      ? 'no nodes flagged against the client CVE registry'
      : `${cve.nodesAffected} node(s) affected by a known client CVE` +
        (cve.nodesExploitable > 0 ? `, ${cve.nodesExploitable} running an exploitable critical build` : '');
  return { score, weight, available: true, detail };
}

/** Client diversity: 100 while the top family holds <=50%, linear to 0 at 100%. */
export function scoreClientDiversity(signals: PostureSignals): PostureComponent {
  const weight = DEFAULT_POSTURE_WEIGHTS.clientDiversity;
  const diversity = signals.clientDiversity;
  if (!diversity) {
    return { score: null, weight, available: false, detail: 'client diversity signal unavailable' };
  }
  const share = Math.max(0, Math.min(100, diversity.topClientSharePct));
  const score = share <= 50 ? 100 : clampScore(100 - 2 * (share - 50));
  const detail = `dominant client family "${diversity.topClientKey}" holds ${share.toFixed(1)}% of the fleet`;
  return { score, weight, available: true, detail };
}

/** Version currency: share of the fleet on the newest build of its client family. */
export function scoreVersionCurrency(signals: PostureSignals): PostureComponent {
  const weight = DEFAULT_POSTURE_WEIGHTS.versionCurrency;
  const currency = signals.versionCurrency;
  if (!currency) {
    return { score: null, weight, available: false, detail: 'version currency signal unavailable' };
  }
  const score = clampScore(pct(currency.nodesOnLatest, signals.totalNodes));
  const detail = currency.latestVersion
    ? `${currency.nodesOnLatest}/${signals.totalNodes} node(s) on the newest build of their client family (latest: ${currency.latestVersion})`
    : 'no parseable client versions reported';
  return { score, weight, available: true, detail };
}

/** Config drift: share of the fleet matching its declared config baseline. */
export function scoreConfigDrift(signals: PostureSignals): PostureComponent {
  const weight = DEFAULT_POSTURE_WEIGHTS.configDrift;
  const drift = signals.configDrift;
  if (!drift) {
    return { score: null, weight, available: false, detail: 'config drift signal unavailable' };
  }
  const score = clampScore(100 - pct(drift.nodesDrifted, signals.totalNodes));
  const detail =
    drift.nodesDrifted === 0
      ? 'no nodes drifted from their config baseline'
      : `${drift.nodesDrifted} node(s) drifted from their config baseline`;
  return { score, weight, available: true, detail };
}

/** Active alerts: each critical costs 25 points, each warning 5. */
export function scoreActiveAlerts(signals: PostureSignals): PostureComponent {
  const weight = DEFAULT_POSTURE_WEIGHTS.activeAlerts;
  const alerts = signals.activeAlerts;
  if (!alerts) {
    return { score: null, weight, available: false, detail: 'active alerts signal unavailable' };
  }
  const score = clampScore(100 - ALERT_PENALTY_CRITICAL * alerts.critical - ALERT_PENALTY_WARNING * alerts.warning);
  const detail =
    alerts.critical === 0 && alerts.warning === 0
      ? 'no active alerts'
      : `${alerts.critical} critical and ${alerts.warning} warning alert(s) active`;
  return { score, weight, available: true, detail };
}

/**
 * Combine the component sub-scores into the 0–100 posture score and tier.
 * Unavailable components are dropped and the remaining weights renormalized.
 * An empty fleet yields score null / tier 'unknown' — there is nothing to
 * vouch for, and a synthetic 100 would be misleading on a public endpoint.
 */
export function computeSecurityPosture(
  signals: PostureSignals,
  weights: PostureWeights = DEFAULT_POSTURE_WEIGHTS,
): SecurityPosture {
  const components: Record<keyof PostureWeights, PostureComponent> = {
    cveExposure: { ...scoreCveExposure(signals), weight: weights.cveExposure },
    clientDiversity: { ...scoreClientDiversity(signals), weight: weights.clientDiversity },
    versionCurrency: { ...scoreVersionCurrency(signals), weight: weights.versionCurrency },
    configDrift: { ...scoreConfigDrift(signals), weight: weights.configDrift },
    activeAlerts: { ...scoreActiveAlerts(signals), weight: weights.activeAlerts },
  };

  if (!Number.isFinite(signals.totalNodes) || signals.totalNodes <= 0) {
    return { score: null, tier: 'unknown', totalNodes: 0, components };
  }

  let weighted = 0;
  let weightSum = 0;
  for (const component of Object.values(components)) {
    if (component.score === null || component.weight <= 0) continue;
    weighted += component.score * component.weight;
    weightSum += component.weight;
  }

  const score = weightSum > 0 ? clampScore(weighted / weightSum) : null;
  return {
    score,
    tier: score === null ? 'unknown' : tierForScore(score),
    totalNodes: signals.totalNodes,
    components,
  };
}

// ─────────────────────────────────────────────────────────────
// Signal derivation from fleet rows (still pure — the route does the SQL)
// ─────────────────────────────────────────────────────────────

/** One fleet node's latest reported client identity. */
export interface FleetClientRow {
  nodeId: string;
  clientType: string | null;
  clientVersion: string | null;
}

/**
 * Derive the node-derived posture signals (CVE exposure, client diversity,
 * version currency) from the fleet's latest client identity rows, reusing
 * the CVE registry matcher and the shared client parser so the posture
 * score agrees with the CVE banner and the diversity panel.
 */
export function deriveFleetSignals(rows: FleetClientRow[]): Pick<
  PostureSignals,
  'totalNodes' | 'cve' | 'clientDiversity' | 'versionCurrency'
> {
  const totalNodes = rows.length;

  let nodesAffected = 0;
  let nodesExploitable = 0;
  const familyCounts = new Map<string, number>();
  const familyLatest = new Map<string, string>();
  let nodesOnLatest = 0;

  for (const row of rows) {
    const matches = matchClientCves(row.clientVersion, row.clientType);
    if (matches.length > 0) {
      nodesAffected += 1;
      if (matches.some((m) => m.cve.exploitable && m.cve.severity === 'critical')) {
        nodesExploitable += 1;
      }
    }

    const parsed = parseClient(row.clientVersion, row.clientType);
    familyCounts.set(parsed.key, (familyCounts.get(parsed.key) ?? 0) + 1);
    if (parsed.version) {
      const known = familyLatest.get(parsed.key);
      if (!known || (compareVersions(parsed.version, known) ?? 0) > 0) {
        familyLatest.set(parsed.key, parsed.version);
      }
    }
  }

  // Second pass for version currency now that each family's newest build is known.
  let latestVersion: string | null = null;
  for (const version of familyLatest.values()) {
    if (!latestVersion || (compareVersions(version, latestVersion) ?? 0) > 0) {
      latestVersion = version;
    }
  }
  for (const row of rows) {
    const parsed = parseClient(row.clientVersion, row.clientType);
    const familyBest = familyLatest.get(parsed.key);
    if (parsed.version && familyBest && (compareVersions(parsed.version, familyBest) ?? -1) === 0) {
      nodesOnLatest += 1;
    }
  }

  let topClientKey = 'unknown';
  let topCount = 0;
  for (const [key, count] of familyCounts) {
    if (count > topCount) {
      topCount = count;
      topClientKey = key;
    }
  }

  return {
    totalNodes,
    cve: { nodesAffected, nodesExploitable },
    clientDiversity: {
      topClientKey,
      topClientSharePct: totalNodes > 0 ? (topCount / totalNodes) * 100 : 0,
    },
    versionCurrency: { latestVersion, nodesOnLatest },
  };
}
