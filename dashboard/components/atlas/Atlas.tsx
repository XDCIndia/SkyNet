import { fetchAnonStatsNodesPayload } from '@/lib/stats-payload';
import { query } from '@/lib/db';
import { parseClient } from '@/lib/clients';
import AtlasClient from './AtlasClient';

export default async function Atlas({ protocol = false }: { protocol?: boolean }) {
  let nodes: object[] | null = protocol ? [] : null;
  if (!protocol) {
    let failed = false;
    const snapshot = await fetchAnonStatsNodesPayload(
      text => query(text),
      () => { failed = true; },
    ).catch(() => null);
    if (snapshot && !failed) {
      nodes = snapshot.nodes.map(n => ({
        name: n.name, chainId: n.chainId, active: n.active, syncing: n.syncing,
        peers: n.peers, blockNumber: n.blockNumber, latencyMs: n.latencyMs,
        country: n.country, lastSeen: n.lastSeen,
        family: parseClient(n.clientVersion, n.clientType).name,
      }));
    }
  }
  return <AtlasClient nodes={nodes} asOf={new Date().toISOString().slice(11, 19)} />;
}
