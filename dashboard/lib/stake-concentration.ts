/**
 * Stake-weighted entity concentration analytics (issue #677).
 *
 * Where the Network Decentralization Index (#434) measures stake spread over
 * individual masternode addresses, this module groups masternodes into
 * ENTITIES first and then measures how stake concentrates across them — one
 * operator running ten masternodes counts once, weighted by its combined
 * stake.
 *
 * Entity resolution: a masternode belongs to the entity keyed by its
 * registration owner address (masternode_snapshots.owner) when present;
 * masternodes without a known owner form singleton entities keyed by their
 * own address (conservative — unknown ownership is treated as independent,
 * never merged). The curated entity-label registry (#726) only supplies
 * display names, never grouping keys, so a generic curated label cannot
 * collapse distinct operators into one bucket.
 *
 * Pure computation layer: the API route
 * (/api/v1/network/stake-concentration) collects DB rows via
 * lib/stake-concentration-db.ts and feeds them to
 * buildStakeConcentrationReport().
 */

import { giniCoefficient, nakamotoCoefficient, type ConcentrationLevel } from './decentralization';

// ─── Inputs ─────────────────────────────────────────────────────────────────

export interface EntityMasternodeStake {
  /** Masternode (coinbase) address. */
  address: string;
  /** Registration owner address, when known. */
  owner: string | null;
  /** Stake in whole XDC (already converted from wei). */
  stakeXdc: number;
}

// ─── Report ─────────────────────────────────────────────────────────────────

export interface StakeEntity {
  /** Normalized owner address, or the masternode address for singletons. */
  key: string;
  /** Curated display name from the entity-label registry, when available. */
  name: string | null;
  /** True when the entity key is a registration owner address. */
  ownerKnown: boolean;
  masternodeCount: number;
  stakeXdc: number;
  /** Share of total stake, 0–1, three decimals. */
  share: number;
}

export interface StakeConcentrationReport {
  generatedAt: string;
  /** Masternodes with usable (positive, finite) stake. */
  masternodeCount: number;
  totalStakeXdc: number;
  /** Distinct entities after grouping by owner. */
  entityCount: number;
  /** Entities running more than one masternode. */
  multiMasternodeEntities: number;
  /** HHI over entity stake shares, 0–1, three decimals. */
  hhi: number;
  /** Same bands as lib/decentralization.ts computeConcentration(). */
  level: ConcentrationLevel;
  /** Min entities controlling >1/3 of total stake (BFT liveness). */
  nakamotoCoefficient: number;
  /** Min entities controlling >2/3 of total stake (finality). */
  supermajorityCoefficient: number;
  /** Gini coefficient over entity stake, 0 (equal) – 1 (max concentration). */
  gini: number;
  topEntity: Pick<StakeEntity, 'key' | 'name' | 'stakeXdc' | 'share'> | null;
  /** All entities, largest stake first. */
  entities: StakeEntity[];
}

/** Normalize an address for grouping: trimmed lowercase, xdc→0x. */
export function normalizeStakeAddress(address: string | null | undefined): string {
  if (!address) return '';
  const trimmed = address.trim().toLowerCase();
  if (trimmed === '') return '';
  return trimmed.replace(/^xdc/, '0x');
}

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/**
 * Group masternode stakes into entities and compute stake-weighted
 * concentration metrics. Masternodes with non-positive or non-finite stake
 * are ignored. `names` optionally maps normalized addresses to curated
 * display names (checked for the owner key first, then member addresses).
 */
export function buildStakeConcentrationReport(
  masternodes: EntityMasternodeStake[],
  opts: { names?: Map<string, string>; now?: Date } = {}
): StakeConcentrationReport {
  const now = opts.now ?? new Date();
  const names = opts.names ?? new Map<string, string>();

  const byEntity = new Map<
    string,
    { ownerKnown: boolean; addresses: string[]; masternodeCount: number; stakeXdc: number }
  >();

  for (const m of masternodes) {
    if (!Number.isFinite(m.stakeXdc) || m.stakeXdc <= 0) continue;
    const owner = normalizeStakeAddress(m.owner);
    const address = normalizeStakeAddress(m.address);
    const ownerKnown = owner !== '' && owner !== ZERO_ADDRESS;
    const key = ownerKnown ? owner : address;
    if (key === '') continue;

    let entry = byEntity.get(key);
    if (!entry) {
      entry = { ownerKnown, addresses: [], masternodeCount: 0, stakeXdc: 0 };
      byEntity.set(key, entry);
    }
    entry.masternodeCount += 1;
    entry.stakeXdc += m.stakeXdc;
    if (address !== '') entry.addresses.push(address);
  }

  const totalStake = Array.from(byEntity.values()).reduce((a, e) => a + e.stakeXdc, 0);

  const entities: StakeEntity[] = Array.from(byEntity.entries())
    .map(([key, e]) => {
      const name =
        names.get(key) ??
        e.addresses.map(a => names.get(a)).find((n): n is string => n != null) ??
        null;
      return {
        key,
        name,
        ownerKnown: e.ownerKnown,
        masternodeCount: e.masternodeCount,
        stakeXdc: Math.round(e.stakeXdc * 100) / 100,
        share: totalStake > 0 ? round3(e.stakeXdc / totalStake) : 0,
      };
    })
    .sort((a, b) => b.stakeXdc - a.stakeXdc || a.key.localeCompare(b.key));

  const weights = entities.map(e => e.stakeXdc);
  const hhi = entities.reduce((sum, e) => sum + e.share * e.share, 0);
  let level: ConcentrationLevel = 'low';
  if (hhi >= 0.25) level = 'high';
  else if (hhi >= 0.15) level = 'moderate';

  const top = entities[0] ?? null;

  return {
    generatedAt: now.toISOString(),
    masternodeCount: entities.reduce((a, e) => a + e.masternodeCount, 0),
    totalStakeXdc: Math.round(totalStake * 100) / 100,
    entityCount: entities.length,
    multiMasternodeEntities: entities.filter(e => e.masternodeCount > 1).length,
    hhi: round3(hhi),
    level,
    nakamotoCoefficient: nakamotoCoefficient(weights, 1 / 3),
    supermajorityCoefficient: nakamotoCoefficient(weights, 2 / 3),
    gini: giniCoefficient(weights),
    topEntity: top ? { key: top.key, name: top.name, stakeXdc: top.stakeXdc, share: top.share } : null,
    entities,
  };
}
