import { NextRequest, NextResponse } from 'next/server';
import { queryAll } from '@/lib/db';
import { authenticateRequest, hasPermission } from '@/lib/auth';
import { getChainConfig, hasRegistryEntry } from '@/lib/chains';
import { BOOTNODES_PERMISSION, NETWORKS_SQL, chainIdFor, isDialableEnode, type NetworkRow } from '@/lib/networks';

// Hits Postgres at request time — must never be pre-rendered at build.
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/networks
 * Public: every network the fleet reports (name, chain id, label, declared genesis, active node count).
 * With a key holding `network:bootnodes` (or a master key): also each network's dialable fleet enodes,
 * which are otherwise stripped from public responses like /api/v1/nodes does.
 * Consumer: ENRScout (sky.xone.sh) builds its network list from this.
 */
export async function GET(request: NextRequest) {
  try {
    const withBootnodes = request.headers.get('authorization')
      ? hasPermission(await authenticateRequest(request), BOOTNODES_PERMISSION)
      : false;

    const rows = await queryAll<NetworkRow>(NETWORKS_SQL);
    const byName = new Map<string, { network: string; chainId: number; name: string; genesisHash: string | null; nodeCount: number; enodes: Set<string> }>();
    for (const r of rows) {
      const chainId = chainIdFor(r.network, r.chain_id);
      if (chainId === undefined) continue;
      const network = r.network.trim().toLowerCase();
      const cfg = hasRegistryEntry(chainId) ? getChainConfig(chainId) : undefined;
      const cur = byName.get(network) ?? {
        network, chainId, name: cfg?.name ?? `Network ${chainId}`, genesisHash: cfg?.genesisHash ?? null, nodeCount: 0, enodes: new Set<string>(),
      };
      cur.nodeCount += Number(r.active_nodes) || 0;
      for (const e of r.enodes ?? []) if (isDialableEnode(e)) cur.enodes.add(e);
      byName.set(network, cur);
    }

    const networks = [...byName.values()]
      .sort((x, y) => y.nodeCount - x.nodeCount || x.chainId - y.chainId)
      .map(({ enodes, ...n }) => (withBootnodes ? { ...n, bootnodes: [...enodes].sort() } : n));

    return NextResponse.json(
      { success: true, generatedAt: new Date().toISOString(), networks },
      { headers: { 'Cache-Control': withBootnodes ? 'private, no-store' : 'public, max-age=60' } },
    );
  } catch (err) {
    console.error('[Networks GET] Error:', err);
    return NextResponse.json({ success: false, error: 'Internal server error' }, { status: 500 });
  }
}
