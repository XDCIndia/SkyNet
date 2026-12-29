import { chainIdForNetworkName } from '@/lib/chains';

/** Permission that unlocks `bootnodes`; registered-node keys never carry it (see #1089). */
export const BOOTNODES_PERMISSION = 'network:bootnodes';

/**
 * Networks with at least one node seen in the last 7 days. One row per (network, chain_id).
 * Enodes come from agent heartbeats (skynet.nodes.enode); skynet.bootnodes is not deployed.
 */
export const NETWORKS_SQL = `
  SELECT network, chain_id,
         COUNT(*) FILTER (WHERE last_seen > NOW() - INTERVAL '24 hours')::int AS active_nodes,
         ARRAY_REMOVE(ARRAY_AGG(DISTINCT enode) FILTER (
           WHERE enode LIKE 'enode://%' AND last_seen > NOW() - INTERVAL '24 hours'), NULL) AS enodes
    FROM skynet.nodes
   WHERE COALESCE(is_active, true) AND last_seen > NOW() - INTERVAL '7 days' AND network IS NOT NULL
   GROUP BY network, chain_id`;

export type NetworkRow = { network: string; chain_id: number | null; active_nodes: number; enodes: string[] | null };

/** `chain-5051` → 5051; registry names (mainnet, apothem, devnet) via the chain registry. */
export function chainIdFor(network: string, chainId: number | null): number | undefined {
  if (chainId != null) return Number(chainId);
  const m = /^chain-(\d+)$/.exec(network);
  return m ? Number(m[1]) : chainIdForNetworkName(network);
}

/** Only enodes a crawler on the internet can dial: drop loopback, private, link-local and CGNAT hosts. */
export function isDialableEnode(enode: string): boolean {
  const m = /^enode:\/\/[0-9a-f]{128}@(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{1,5})(\?.*)?$/i.exec(enode);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  const port = Number(m[5]);
  if (port === 0 || port > 65535 || [m[1], m[2], m[3], m[4]].some((o) => Number(o) > 255)) return false;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  return true;
}
