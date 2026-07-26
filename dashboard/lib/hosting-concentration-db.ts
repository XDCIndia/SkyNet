/**
 * DB collection layer for the hosting/ASN concentration analytics
 * (issue #644).
 *
 * Pulls the two live inputs (fleet node ASN/provider columns from migration
 * 157, unique peer ASN strings from peer_snapshots) for
 * buildHostingConcentrationReport(). Kept separate from
 * lib/hosting-concentration.ts so the computation layer stays pure and
 * unit-testable.
 */

import { queryAll } from '@/lib/db';
import type {
  FleetHostingInput,
  PeerHostingInput,
} from '@/lib/hosting-concentration';

// "Live" = reported within this window; matches the v_stats_* freshness model.
const LIVE_WINDOW = '15 minutes';
// Peer snapshots arrive per collection cycle; 6h tolerates missed cycles
// while still reflecting the current peer set.
const PEER_WINDOW = '6 hours';

export async function collectHostingInputs(): Promise<{
  nodes: FleetHostingInput[];
  peers: PeerHostingInput[];
}> {
  const [nodeRows, peerRows] = await Promise.all([
    queryAll(
      `SELECT asn, asn_name, hosting_provider
       FROM skynet.nodes
       WHERE is_active = true
         AND last_seen >= NOW() - INTERVAL '${LIVE_WINDOW}'`
    ),
    queryAll(
      `SELECT DISTINCT ON (peer_enode) peer_enode, asn
       FROM skynet.peer_snapshots
       WHERE collected_at >= NOW() - INTERVAL '${PEER_WINDOW}'
       ORDER BY peer_enode, collected_at DESC`
    ),
  ]);

  return {
    nodes: (nodeRows as any[]).map(r => ({
      asn: r.asn != null ? Number(r.asn) : null,
      asnName: r.asn_name ?? null,
      hostingProvider: r.hosting_provider ?? null,
    })),
    peers: (peerRows as any[]).map(r => ({
      enode: r.peer_enode,
      asn: r.asn ?? null,
    })),
  };
}
