import { NextRequest, NextResponse } from 'next/server';
import { query } from '@/lib/db';
import { getCache, setCache } from '@/lib/redis';
import {
  PeerSnapshot,
  PeerIntelligenceResponse,
} from '@/lib/types/peer-intelligence';
import {
  buildPeerAwareGraph,
  analyzeSubnets,
  analyzeAsns,
  buildRisks,
  computeSummary,
  FleetNode,
} from '@/lib/peer-intelligence';

export const dynamic = 'force-dynamic';

/**
 * GET /api/v2/peers/intelligence
 * Returns peer intelligence graph: topology, centrality, subnet/ASN diversity, risks.
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const nodeIdsParam = searchParams.get('nodeIds');
    const networkParam = searchParams.get('network');
    const nodeFilter = nodeIdsParam
      ? nodeIdsParam.split(',').map((s) => s.trim()).filter(Boolean)
      : null;

    const cacheKey = `peer-intelligence:${networkParam || 'all'}:${nodeFilter?.join(',') || 'all'}`;
    const cached = await getCache<PeerIntelligenceResponse>(cacheKey);
    if (cached) {
      return NextResponse.json(cached);
    }

    const filters: string[] = ['n.is_active = true'];
    const params: unknown[] = [];

    if (nodeFilter?.length) {
      params.push(nodeFilter);
      filters.push(`n.id = ANY($${params.length}::uuid[])`);
    }

    if (networkParam) {
      params.push(networkParam);
      filters.push(`n.network = $${params.length}`);
    }

    const whereClause = filters.map((f, i) => (i === 0 ? `WHERE ${f}` : `  AND ${f}`)).join('\n');

    const nodesResult = await query(
      `
      SELECT
        n.id,
        n.name,
        n.client_type,
        n.role,
        n.peer_count,
        n.location_lat,
        n.location_lng,
        n.location_country,
        n.location_city
      FROM skynet.nodes n
      ${whereClause}
      ORDER BY n.name
      `,
      params
    );

    if (nodesResult.rows.length === 0) {
      return NextResponse.json({
        generatedAt: new Date().toISOString(),
        summary: {
          totalManagedNodes: 0,
          totalObservedPeers: 0,
          avgPeersPerNode: 0,
          subnetDiversityScore: 0,
          asnDiversityScore: 0,
          dependencyConcentrationScore: 0,
          isolationRiskScore: 0,
        },
        nodes: [],
        edges: [],
        subnets: [],
        asns: [],
        risks: [],
      });
    }

    const rawFleetNodes: FleetNode[] = nodesResult.rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      clientType: String(r.client_type ?? 'unknown'),
      role: String(r.role ?? 'unknown'),
      peerCount: Number(r.peer_count ?? 0),
      geo:
        r.location_lat != null && r.location_lng != null
          ? {
              lat: Number(r.location_lat),
              lng: Number(r.location_lng),
              country: r.location_country ? String(r.location_country) : null,
              countryCode: r.location_country ? String(r.location_country) : null,
              city: r.location_city ? String(r.location_city) : null,
            }
          : null,
    }));

    const nodeIds = rawFleetNodes.map((n) => n.id);
    const peerParams: unknown[] = [nodeIds];
    const peerFilters = ['ps.node_id = ANY($1::uuid[])'];

    if (networkParam) {
      peerParams.push(networkParam);
      peerFilters.push(`EXISTS (
        SELECT 1 FROM skynet.nodes n2
        WHERE n2.id = ps.node_id AND n2.network = $${peerParams.length}
      )`);
    }

    const snapshotsResult = await query(
      `
      SELECT DISTINCT ON (ps.node_id, ps.peer_enode)
        ps.node_id,
        ps.peer_enode,
        ps.remote_ip,
        ps.client_type,
        ps.asn,
        ps.lat,
        ps.lng,
        ps.country,
        ps.country_code,
        ps.city
      FROM skynet.peer_snapshots ps
      WHERE ${peerFilters.join(' AND ')}
      ORDER BY ps.node_id, ps.peer_enode, ps.collected_at DESC
      `,
      peerParams
    );

    const snapshots: PeerSnapshot[] = snapshotsResult.rows.map((r) => ({
      nodeId: String(r.node_id),
      peerEnode: String(r.peer_enode),
      remoteIp: r.remote_ip ? String(r.remote_ip) : null,
      clientType: r.client_type ? String(r.client_type) : null,
      asn: r.asn ? String(r.asn) : null,
      country: r.country ? String(r.country) : null,
      countryCode: r.country_code ? String(r.country_code) : null,
      city: r.city ? String(r.city) : null,
      lat: r.lat != null ? Number(r.lat) : null,
      lng: r.lng != null ? Number(r.lng) : null,
    } as PeerSnapshot));

    const { fleetNodes, peerNodes, allNodes, edges, nodePeers } = buildPeerAwareGraph(rawFleetNodes, snapshots);
    const subnets = analyzeSubnets(fleetNodes, nodePeers);
    const asns = analyzeAsns(nodePeers);
    const risks = buildRisks(fleetNodes, edges, subnets, asns);
    const summary = computeSummary(fleetNodes, allNodes, edges, subnets, asns, risks);

    const response: PeerIntelligenceResponse = {
      generatedAt: new Date().toISOString(),
      summary,
      nodes: allNodes,
      edges,
      subnets,
      asns,
      risks,
    };

    await setCache(cacheKey, response, 30);

    return NextResponse.json(response);
  } catch (error: any) {
    console.error('Error building peer intelligence:', error);
    return NextResponse.json(
      { error: 'Failed to build peer intelligence', detail: error.message },
      { status: 500 }
    );
  }
}
