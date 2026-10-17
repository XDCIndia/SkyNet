/**
 * Hosting / ASN concentration analytics (issue #644).
 *
 * Pure computation layer: per-ASN and per-provider concentration (HHI via
 * lib/decentralization.ts `computeConcentration`) over the active fleet
 * (skynet.nodes enriched by the geo-enrich worker, migration 157) and over
 * unique peers (skynet.peer_snapshots.asn), plus a concentration
 * contra-score — 0–100, higher = more hosting-diverse — which is the
 * renormalized average of (1 - HHI) across the available dimensions and
 * carries the worst dimension's concentration level.
 *
 * The API route (/api/v1/network/concentration) collects DB rows via
 * lib/hosting-concentration-db.ts and feeds them to
 * buildHostingConcentrationReport(); this module stays I/O-free and
 * unit-testable.
 */

import {
  computeConcentration,
  type ConcentrationLevel,
  type ConcentrationReport,
} from '@/lib/decentralization';
import {
  asnKey,
  normalizeHostingProvider,
  parseAsnString,
  providerDisplayKey,
} from '@/lib/hosting-providers';

// ─── Inputs ─────────────────────────────────────────────────────────────────

export interface FleetHostingInput {
  /** Numeric ASN from geo enrichment, null when not yet enriched. */
  asn: number | null;
  asnName: string | null;
  /** Canonical provider persisted by the geo-enrich worker. */
  hostingProvider: string | null;
}

export interface PeerHostingInput {
  /** Unique peer identity — peers are counted once even when several fleet
   *  nodes report them (same convention as lib/decentralization.ts). */
  enode: string;
  /** Raw peer_snapshots ASN string, e.g. "AS24940 Hetzner Online GmbH". */
  asn: string | null;
}

// ─── Bucket keys ────────────────────────────────────────────────────────────

/** Fleet node → ASN bucket key ("AS16509"), null when unknown. */
export function fleetAsnKey(node: FleetHostingInput): string | null {
  return node.asn != null ? asnKey(node.asn) : null;
}

/** Fleet node → provider bucket key (canonical provider, else ASN name). */
export function fleetProviderKey(node: FleetHostingInput): string | null {
  const stored = node.hostingProvider?.trim();
  if (stored) return stored;
  return providerDisplayKey({ asn: node.asn, asnName: node.asnName });
}

/** Peer → ASN bucket key, normalizing "AS24940 Hetzner…" → "AS24940". */
export function peerAsnKey(rawAsn: string | null): string | null {
  const parsed = parseAsnString(rawAsn);
  if (parsed.asn != null) return asnKey(parsed.asn);
  return parsed.name;
}

/** Peer → provider bucket key via the same normalization as fleet nodes. */
export function peerProviderKey(rawAsn: string | null): string | null {
  const parsed = parseAsnString(rawAsn);
  return providerDisplayKey({ asn: parsed.asn, asnName: parsed.name });
}

// ─── Contra-score ───────────────────────────────────────────────────────────

export interface HostingContraScore {
  /** 0–100; 100 = perfectly spread, 0 = single network hosts everything. */
  score: number;
  /** Worst concentration level across the dimensions that have data. */
  level: ConcentrationLevel | null;
  /** Per-dimension diversity (1 - HHI), 0–1, only for dimensions with data. */
  components: {
    fleetProvider?: number;
    fleetAsn?: number;
    peerProvider?: number;
    peerAsn?: number;
  };
}

/**
 * Concentration contra-score: the mean diversity (1 - HHI) of every
 * dimension that has data, scaled to 0–100. Equal weights keep it readable;
 * a network concentrated on any single dimension drags the score down.
 */
export function computeHostingContraScore(dimensions: {
  fleetProvider: ConcentrationReport;
  fleetAsn: ConcentrationReport;
  peerProvider: ConcentrationReport;
  peerAsn: ConcentrationReport;
}): HostingContraScore {
  const entries = Object.entries(dimensions).filter(([, r]) => r.total > 0);
  const components: HostingContraScore['components'] = {};

  if (entries.length === 0) {
    return { score: 0, level: null, components };
  }

  let sum = 0;
  let level: ConcentrationLevel | null = 'low';
  for (const [key, report] of entries) {
    const diversity = Math.round((1 - report.hhi) * 1000) / 1000;
    components[key as keyof HostingContraScore['components']] = diversity;
    sum += 1 - report.hhi;
    if (report.level === 'high') level = 'high';
    else if (report.level === 'moderate' && level === 'low') level = 'moderate';
  }

  return { score: Math.round((sum / entries.length) * 100), level, components };
}

// ─── Report ─────────────────────────────────────────────────────────────────

export interface HostingDimensionReport extends ConcentrationReport {
  /** Items with a known (non-'Unknown') bucket — enrichment coverage. */
  enriched: number;
}

export interface HostingConcentrationReport {
  generatedAt: string;
  /** Concentration across active fleet nodes (geo-enrich ASN data). */
  fleet: { asn: HostingDimensionReport; provider: HostingDimensionReport };
  /** Concentration across unique peers (peer_snapshots ASN strings). */
  peers: { asn: HostingDimensionReport; provider: HostingDimensionReport };
  contraScore: HostingContraScore;
}

function withCoverage(report: ConcentrationReport): HostingDimensionReport {
  const enriched = report.entries
    .filter((e) => e.key !== 'Unknown')
    .reduce((a, e) => a + e.count, 0);
  return { ...report, enriched };
}

export function buildHostingConcentrationReport(
  nodes: FleetHostingInput[],
  peers: PeerHostingInput[],
  opts: { now?: Date } = {},
): HostingConcentrationReport {
  const now = opts.now ?? new Date();

  // Unique peers per bucket — multi-node edges must not skew distribution.
  const asnByEnode = new Map<string, string | null>();
  for (const p of peers) {
    if (!p.enode) continue;
    if (!asnByEnode.has(p.enode)) asnByEnode.set(p.enode, p.asn);
  }
  const peerAsns = Array.from(asnByEnode.values());

  const fleetAsn = withCoverage(computeConcentration(nodes.map(fleetAsnKey)));
  const fleetProvider = withCoverage(computeConcentration(nodes.map(fleetProviderKey)));
  const peerAsn = withCoverage(computeConcentration(peerAsns.map(peerAsnKey)));
  const peerProvider = withCoverage(computeConcentration(peerAsns.map(peerProviderKey)));

  return {
    generatedAt: now.toISOString(),
    fleet: { asn: fleetAsn, provider: fleetProvider },
    peers: { asn: peerAsn, provider: peerProvider },
    contraScore: computeHostingContraScore({
      fleetProvider,
      fleetAsn,
      peerProvider,
      peerAsn,
    }),
  };
}
