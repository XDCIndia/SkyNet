import { parseClient } from '@/lib/clients';
import {
  buildNodesMessageData, STATS_NODES_SNAPSHOT_SQL,
  type StatsQueryFn, type StatsRow,
} from '@/lib/stats-payload';

// Atlas never consumes the network rollup or managed-node flag. Keep the
// shared freshness filter, cap, deduplication and anonymous masking.
export async function fetchAtlasNodes(read: StatsQueryFn) {
  const { rows } = await read(STATS_NODES_SNAPSHOT_SQL);
  const { nodes } = buildNodesMessageData(rows as StatsRow[], [], true);
  return nodes.map(n => ({
    name: n.name, chainId: n.chainId, active: n.active, syncing: n.syncing,
    peers: n.peers, blockNumber: n.blockNumber, latencyMs: n.latencyMs,
    country: n.country, lastSeen: n.lastSeen,
    family: parseClient(n.clientVersion, n.clientType).name,
  }));
}
