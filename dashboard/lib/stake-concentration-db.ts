/**
 * DB collection layer for stake-weighted entity concentration (issue #677).
 *
 * Pulls the latest masternode stake snapshots (address, owner, stake_xdc)
 * and the curated display names from the entity-label registry (#726), then
 * hands everything to the pure computation layer in
 * lib/stake-concentration.ts. Kept separate so the computation layer stays
 * pure and unit-testable.
 */

import { queryAll } from '@/lib/db';
import { getEntityLabels } from '@/lib/entity-labels';
import {
  buildStakeConcentrationReport,
  normalizeStakeAddress,
  type EntityMasternodeStake,
  type StakeConcentrationReport,
} from '@/lib/stake-concentration';

// Masternode stake snapshots are infrequent; use the latest per address
// within a week (same window as lib/decentralization-db.ts).
const STAKE_WINDOW = '7 days';

export async function collectEntityMasternodeStakes(): Promise<EntityMasternodeStake[]> {
  const rows = await queryAll(
    `SELECT DISTINCT ON (address) address, owner, stake_xdc
     FROM skynet.masternode_snapshots
     WHERE chain_id = 50 AND stake_xdc IS NOT NULL
       AND collected_at >= NOW() - INTERVAL '${STAKE_WINDOW}'
     ORDER BY address, collected_at DESC`
  );

  return (rows as any[]).map(r => ({
    address: r.address,
    owner: r.owner ?? null,
    stakeXdc: Number(r.stake_xdc),
  }));
}

/**
 * Build the stake-weighted entity concentration report from live DB inputs.
 * Display names come from the curated entity-label registry; grouping is by
 * registration owner address (see lib/stake-concentration.ts).
 */
export async function buildStakeConcentrationFromDb(): Promise<StakeConcentrationReport> {
  const masternodes = await collectEntityMasternodeStakes();

  const addresses = masternodes.flatMap(m => [m.address, m.owner].filter(Boolean) as string[]);
  const labels = getEntityLabels(addresses);
  const names = new Map<string, string>();
  for (const [address, label] of labels) {
    const name = label.entity ?? label.label;
    if (name) names.set(normalizeStakeAddress(address), name);
  }

  return buildStakeConcentrationReport(masternodes, { names });
}
