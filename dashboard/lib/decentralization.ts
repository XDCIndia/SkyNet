/**
 * Network Decentralization Index (issue #434).
 *
 * Pure computation layer: stake-weighted Nakamoto coefficient, stake Gini
 * coefficient, geo/ISP concentration (HHI over unique peers, same thresholds
 * as lib/peer-intelligence.ts), client diversity (delegates to lib/clients.ts
 * grouping) and a composite censorship-resistance score. The API route
 * (/api/v1/network/decentralization) collects DB rows and feeds them to
 * buildDecentralizationReport(); the daily cron route upserts the result into
 * skynet.decentralization_snapshots (migration 153) for historical trends.
 */

import {
  aggregateClientDiversity,
  findSuperminorityRisk,
  type ClientDiversityGroup,
  type SuperminorityRisk,
} from '@/lib/clients';

// ─── Inputs ─────────────────────────────────────────────────────────────────

export interface MasternodeStake {
  address: string;
  /** Stake in whole XDC (already converted from wei). */
  stakeXdc: number;
}

export interface FleetNodeInput {
  clientType: string | null;
  clientVersion: string | null;
}

export interface PeerGeoInput {
  /** Unique peer identity — peers are counted once even when several fleet
   *  nodes report them (same convention as peer-intelligence). */
  enode: string;
  country: string | null;
  asn: string | null;
}

export interface DecentralizationInputs {
  masternodes: MasternodeStake[];
  nodes: FleetNodeInput[];
  peers: PeerGeoInput[];
}

// ─── Stake distribution ─────────────────────────────────────────────────────

export interface StakeHolder {
  address: string;
  stakeXdc: number;
  /** Share of total stake, 0–1, three decimals. */
  share: number;
}

export interface StakeDistribution {
  masternodeCount: number;
  totalStakeXdc: number;
  /** Min validators controlling >1/3 of stake (BFT liveness threshold). */
  nakamotoCoefficient: number;
  /** Min validators controlling >2/3 of stake (finality threshold). */
  supermajorityCoefficient: number;
  /** Gini coefficient over stake, 0 (equal) – 1 (max concentration). */
  gini: number;
  /** Stake share of the largest holder, 0–1, three decimals. */
  topHolderShare: number;
  /** Top 5 holders by stake. */
  topHolders: StakeHolder[];
}

/**
 * Minimum number of entities needed to control more than `threshold` of the
 * total weight. Weights are sorted descending; entities with non-positive or
 * non-finite weight are ignored. Returns 0 when there is no usable weight.
 */
export function nakamotoCoefficient(weights: number[], threshold = 1 / 3): number {
  const usable = weights.filter(w => Number.isFinite(w) && w > 0).sort((a, b) => b - a);
  const total = usable.reduce((a, b) => a + b, 0);
  if (total <= 0) return 0;
  let cumulative = 0;
  let count = 0;
  for (const w of usable) {
    cumulative += w;
    count++;
    if (cumulative > total * threshold) break;
  }
  return count;
}

/**
 * Gini coefficient over non-negative values: 0 = perfectly equal, →1 = one
 * entity holds everything. Empty/single/zero-total inputs return 0.
 */
export function giniCoefficient(values: number[]): number {
  const xs = values.filter(v => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  const n = xs.length;
  if (n === 0) return 0;
  const total = xs.reduce((a, b) => a + b, 0);
  if (total === 0) return 0;
  let weighted = 0;
  for (let i = 0; i < n; i++) {
    weighted += (i + 1) * xs[i]!;
  }
  const g = (2 * weighted) / (n * total) - (n + 1) / n;
  // Clamp float noise.
  return Math.min(1, Math.max(0, Math.round(g * 1000) / 1000));
}

export function buildStakeDistribution(stakes: MasternodeStake[]): StakeDistribution | null {
  const usable = stakes
    .filter(s => Number.isFinite(s.stakeXdc) && s.stakeXdc > 0)
    .sort((a, b) => b.stakeXdc - a.stakeXdc);
  if (usable.length === 0) return null;

  const weights = usable.map(s => s.stakeXdc);
  const total = weights.reduce((a, b) => a + b, 0);

  return {
    masternodeCount: usable.length,
    totalStakeXdc: Math.round(total * 100) / 100,
    nakamotoCoefficient: nakamotoCoefficient(weights, 1 / 3),
    supermajorityCoefficient: nakamotoCoefficient(weights, 2 / 3),
    gini: giniCoefficient(weights),
    topHolderShare: total > 0 ? Math.round((usable[0]!.stakeXdc / total) * 1000) / 1000 : 0,
    topHolders: usable.slice(0, 5).map(s => ({
      address: s.address,
      stakeXdc: s.stakeXdc,
      share: Math.round((s.stakeXdc / total) * 1000) / 1000,
    })),
  };
}

// ─── Concentration (geo / ISP) ──────────────────────────────────────────────

export type ConcentrationLevel = 'low' | 'moderate' | 'high';

export interface ConcentrationEntry {
  key: string;
  count: number;
  /** Share of the total, 0–1, three decimals. */
  share: number;
}

export interface ConcentrationReport {
  total: number;
  uniqueKeys: number;
  /** Herfindahl–Hirschman index over shares, 0–1, three decimals. */
  hhi: number;
  /** HHI < 0.15 low, 0.15–0.25 moderate, above concentrated — same bands as
   *  computeGeoConcentration() in lib/peer-intelligence.ts. */
  level: ConcentrationLevel | null;
  /** #883: false when total === 0 — nothing measured, so level is null (never 'low'). */
  measured: boolean;
  top: ConcentrationEntry | null;
  /** All entries, most common first. */
  entries: ConcentrationEntry[];
}

/**
 * HHI concentration over a set of bucket keys (one item each — callers
 * dedupe first, e.g. unique peers by enode). Null/empty keys bucket as
 * 'Unknown' so coverage gaps are visible rather than silently dropped.
 */
export function computeConcentration(keys: Array<string | null | undefined>): ConcentrationReport {
  const counts = new Map<string, number>();
  for (const k of keys) {
    const key = k && k.trim().length > 0 ? k.trim() : 'Unknown';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const total = Array.from(counts.values()).reduce((a, b) => a + b, 0);
  const entries: ConcentrationEntry[] = Array.from(counts.entries())
    .map(([key, count]) => ({
      key,
      count,
      share: total > 0 ? Math.round((count / total) * 1000) / 1000 : 0,
    }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));

  const hhi = entries.reduce((sum, e) => sum + e.share * e.share, 0);
  const measured = total > 0;
  let level: ConcentrationLevel | null = null;
  if (measured) {
    level = 'low';
    if (hhi >= 0.25) level = 'high';
    else if (hhi >= 0.15) level = 'moderate';
  }

  return {
    total,
    uniqueKeys: counts.size,
    hhi: Math.round(hhi * 1000) / 1000,
    level,
    measured,
    top: entries[0] ?? null,
    entries,
  };
}

// ─── Censorship resistance ──────────────────────────────────────────────────

export interface CensorshipResistance {
  /** Composite score, 0–100. */
  score: number;
  /** Individual 0–1 component scores actually used (missing data omitted). */
  components: {
    /** Nakamoto coefficient relative to HEALTHY_NAKAMOTO_TARGET (capped at 1). */
    stakeDistribution?: number;
    /** 1 - dominant client share. */
    clientDiversity?: number;
    /** 1 - geo HHI. */
    geoSpread?: number;
    /** 1 - ASN HHI. */
    ispSpread?: number;
    /** 1 - stake Gini. */
    stakeEquality?: number;
  };
}

/**
 * A network where an attacker must compromise at least this many validators
 * to cross the ⅓ stake threshold is considered fully resilient for the
 * stake-distribution component. Normalizing against an absolute target (not
 * masternodeCount/3) keeps tiny validator sets from scoring perfectly just
 * because the ratio looks fine at n=2.
 */
export const HEALTHY_NAKAMOTO_TARGET = 10;

/**
 * Composite 0–100 score. Each available component contributes its weight;
 * weights renormalize when a component has no data, so a fleet without
 * masternode stake snapshots still gets a score from what is known.
 */
export function computeCensorshipResistance(input: {
  stake: StakeDistribution | null;
  geo: ConcentrationReport;
  isp: ConcentrationReport;
  dominantClientShare: number | null; // 0–1
}): CensorshipResistance {
  const weighted: Array<{ value: number; weight: number }> = [];

  if (input.stake) {
    weighted.push({
      value: Math.min(1, input.stake.nakamotoCoefficient / HEALTHY_NAKAMOTO_TARGET),
      weight: 0.3,
    });
    weighted.push({ value: 1 - input.stake.gini, weight: 0.1 });
  }
  if (input.dominantClientShare != null) {
    weighted.push({ value: 1 - input.dominantClientShare, weight: 0.25 });
  }
  if (input.geo.total > 0) {
    weighted.push({ value: 1 - input.geo.hhi, weight: 0.2 });
  }
  if (input.isp.total > 0) {
    weighted.push({ value: 1 - input.isp.hhi, weight: 0.15 });
  }

  if (weighted.length === 0) {
    return { score: 0, components: {} };
  }

  const totalWeight = weighted.reduce((a, w) => a + w.weight, 0);
  const score = weighted.reduce((a, w) => a + (w.value * w.weight) / totalWeight, 0);

  const components: CensorshipResistance['components'] = {};
  if (input.stake) {
    components.stakeDistribution =
      Math.round(Math.min(1, input.stake.nakamotoCoefficient / HEALTHY_NAKAMOTO_TARGET) * 1000) / 1000;
    components.stakeEquality = Math.round((1 - input.stake.gini) * 1000) / 1000;
  }
  if (input.dominantClientShare != null) {
    components.clientDiversity = Math.round((1 - input.dominantClientShare) * 1000) / 1000;
  }
  if (input.geo.total > 0) {
    components.geoSpread = Math.round((1 - input.geo.hhi) * 1000) / 1000;
  }
  if (input.isp.total > 0) {
    components.ispSpread = Math.round((1 - input.isp.hhi) * 1000) / 1000;
  }

  return { score: Math.round(score * 100), components };
}

// ─── Report ─────────────────────────────────────────────────────────────────

export interface ClientDiversitySummary {
  totalNodes: number;
  groups: ClientDiversityGroup[];
  dominant: { key: string; name: string; count: number; pct: number } | null;
  superminority: SuperminorityRisk | null;
}

export interface DecentralizationReport {
  generatedAt: string;
  /** Null when no masternode stake data is available. */
  stake: StakeDistribution | null;
  /** Geo concentration across unique peers. */
  geo: ConcentrationReport;
  /** ISP/ASN concentration across unique peers. */
  isp: ConcentrationReport;
  clients: ClientDiversitySummary;
  censorshipResistance: CensorshipResistance;
}

export function buildDecentralizationReport(
  inputs: DecentralizationInputs,
  opts: { now?: Date } = {}
): DecentralizationReport {
  const now = opts.now ?? new Date();

  const stake = buildStakeDistribution(inputs.masternodes);

  // Unique peers per bucket — multi-node edges must not skew distribution.
  const countryByEnode = new Map<string, string | null>();
  const asnByEnode = new Map<string, string | null>();
  for (const p of inputs.peers) {
    if (!p.enode) continue;
    if (!countryByEnode.has(p.enode)) countryByEnode.set(p.enode, p.country);
    if (!asnByEnode.has(p.enode)) asnByEnode.set(p.enode, p.asn);
  }
  const geo = computeConcentration(Array.from(countryByEnode.values()));
  const isp = computeConcentration(Array.from(asnByEnode.values()));

  const groups = aggregateClientDiversity(
    inputs.nodes.map(n => ({ clientType: n.clientType, clientVersion: n.clientVersion }))
  );
  const dominant = groups.length > 0 ? groups[0] : null;

  const censorshipResistance = computeCensorshipResistance({
    stake,
    geo,
    isp,
    dominantClientShare: dominant ? dominant.pct / 100 : null,
  });

  return {
    generatedAt: now.toISOString(),
    stake,
    geo,
    isp,
    clients: {
      totalNodes: inputs.nodes.length,
      groups,
      dominant: dominant
        ? { key: dominant.key, name: dominant.name, count: dominant.count, pct: dominant.pct }
        : null,
      superminority: findSuperminorityRisk(groups),
    },
    censorshipResistance,
  };
}
