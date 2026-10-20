/**
 * DB collection layer for the Network Decentralization Index (issue #434).
 *
 * Pulls the three live inputs (masternode stakes, fleet clients, peer
 * geo/ASN) for buildDecentralizationReport() and maps a finished report onto
 * a skynet.decentralization_snapshots row (migration 153) for the daily
 * rollup. Kept separate from lib/decentralization.ts so the computation
 * layer stays pure and unit-testable.
 */

import { queryAll } from '@/lib/db';
import type {
  DecentralizationInputs,
  DecentralizationReport,
  MasternodeStake,
} from '@/lib/decentralization';

// "Live" = reported within this window; matches the v_stats_* freshness model.
const LIVE_WINDOW = '15 minutes';
// Peer snapshots arrive per collection cycle; 6h tolerates missed cycles
// while still reflecting the current peer set.
const PEER_WINDOW = '6 hours';
// Masternode stake snapshots are infrequent; use the latest per address
// within a week.
const STAKE_WINDOW = '7 days';

export async function collectDecentralizationInputs(): Promise<DecentralizationInputs> {
  const [nodeRows, peerRows, stakeRows] = await Promise.all([
    queryAll(
      `SELECT client_type, client_version
       FROM skynet.v_stats_nodes
       WHERE last_seen >= NOW() - INTERVAL '${LIVE_WINDOW}'`
    ),
    queryAll(
      `SELECT DISTINCT ON (peer_enode) peer_enode, country, asn
       FROM skynet.peer_snapshots
       WHERE collected_at >= NOW() - INTERVAL '${PEER_WINDOW}'
       ORDER BY peer_enode, collected_at DESC`
    ),
    queryAll(
      `SELECT DISTINCT ON (address) address, stake_xdc
       FROM skynet.masternode_snapshots
       WHERE chain_id = 50 AND stake_xdc IS NOT NULL
         AND collected_at >= NOW() - INTERVAL '${STAKE_WINDOW}'
       ORDER BY address, collected_at DESC`
    ),
  ]);

  const masternodes: MasternodeStake[] = (stakeRows as any[]).map(r => ({
    address: r.address,
    stakeXdc: Number(r.stake_xdc),
  }));

  return {
    masternodes,
    nodes: (nodeRows as any[]).map(r => ({
      clientType: r.client_type ?? null,
      clientVersion: r.client_version ?? null,
    })),
    peers: (peerRows as any[]).map(r => ({
      enode: r.peer_enode,
      country: r.country ?? null,
      asn: r.asn ?? null,
    })),
  };
}

/** Column order shared by the snapshot INSERT and the history SELECT. */
export const SNAPSHOT_COLUMNS = `
  snapshot_day, snapshot_at, masternode_count, total_stake_xdc,
  nakamoto_coefficient, supermajority_coefficient, stake_gini,
  geo_hhi, geo_top_country, geo_top_country_share,
  asn_hhi, top_asn, top_asn_share,
  client_count, dominant_client, dominant_client_share,
  censorship_score, peers_counted, nodes_counted
`;

/** Positional params for INSERT ... VALUES ($1..$18) matching SNAPSHOT_COLUMNS. */
export function snapshotParams(report: DecentralizationReport): unknown[] {
  return [
    new Date(report.generatedAt), // snapshot_at; snapshot_day is CURRENT_DATE
    report.stake?.masternodeCount ?? null,
    report.stake?.totalStakeXdc ?? null,
    report.stake?.nakamotoCoefficient ?? null,
    report.stake?.supermajorityCoefficient ?? null,
    report.stake?.gini ?? null,
    report.geo.hhi,
    report.geo.top?.key ?? null,
    report.geo.top?.share ?? null,
    report.isp.hhi,
    report.isp.top?.key ?? null,
    report.isp.top?.share ?? null,
    report.clients.groups.length,
    report.clients.dominant?.name ?? null,
    report.clients.dominant != null ? report.clients.dominant.pct / 100 : null,
    report.censorshipResistance.score,
    report.geo.total,
    report.clients.totalNodes,
  ];
}

export interface DecentralizationTrendPoint {
  day: string;
  masternodeCount: number | null;
  nakamotoCoefficient: number | null;
  supermajorityCoefficient: number | null;
  stakeGini: number | null;
  geoHhi: number | null;
  asnHhi: number | null;
  dominantClient: string | null;
  dominantClientShare: number | null;
  censorshipScore: number | null;
}

export function trendPointFromRow(r: any): DecentralizationTrendPoint {
  return {
    day: r.snapshot_day instanceof Date ? r.snapshot_day.toISOString().slice(0, 10) : String(r.snapshot_day),
    masternodeCount: r.masternode_count != null ? Number(r.masternode_count) : null,
    nakamotoCoefficient: r.nakamoto_coefficient != null ? Number(r.nakamoto_coefficient) : null,
    supermajorityCoefficient: r.supermajority_coefficient != null ? Number(r.supermajority_coefficient) : null,
    stakeGini: r.stake_gini != null ? Number(r.stake_gini) : null,
    geoHhi: r.geo_hhi != null ? Number(r.geo_hhi) : null,
    asnHhi: r.asn_hhi != null ? Number(r.asn_hhi) : null,
    dominantClient: r.dominant_client ?? null,
    dominantClientShare: r.dominant_client_share != null ? Number(r.dominant_client_share) : null,
    censorshipScore: r.censorship_score != null ? Number(r.censorship_score) : null,
  };
}
