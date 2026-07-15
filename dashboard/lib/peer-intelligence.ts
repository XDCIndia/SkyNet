import {
  PeerIntelligenceNode,
  PeerIntelligenceEdge,
  SubnetGroup,
  AsnGroup,
  PeerIntelligenceRisk,
  PeerSnapshot,
  cidrFromIp,
  scoreToStatus,
} from './types/peer-intelligence';
import { getExternalPeerGeo, UNKNOWN_GEO, getDemoFleetNodeGeo } from './geo';

interface FleetNode {
  id: string;
  name: string;
  clientType: string;
  role: string;
  peerCount: number;
  geo?: {
    lat: number;
    lng: number;
    country: string | null;
    countryCode: string | null;
    city: string | null;
  } | null;
}

export type { FleetNode };

export function buildPeerGraph(fleetNodes: FleetNode[], snapshots: PeerSnapshot[]) {
  // Group snapshots by node
  const nodePeers = new Map<string, Map<string, PeerSnapshot>>();
  snapshots.forEach((snap) => {
    if (!nodePeers.has(snap.nodeId)) {
      nodePeers.set(snap.nodeId, new Map());
    }
    // Deduplicate by enode, keep latest (order is assumed DESC by collected_at)
    if (!nodePeers.get(snap.nodeId)!.has(snap.peerEnode)) {
      nodePeers.get(snap.nodeId)!.set(snap.peerEnode, snap);
    }
  });

  // Build edges based on shared peers (Jaccard-like overlap)
  const edges: PeerIntelligenceEdge[] = [];
  const nodeIds = fleetNodes.map((n) => n.id);

  for (let i = 0; i < nodeIds.length; i++) {
    for (let j = i + 1; j < nodeIds.length; j++) {
      const a = nodeIds[i]!;
      const b = nodeIds[j]!;
      const peersA = nodePeers.get(a);
      const peersB = nodePeers.get(b);
      if (!peersA || !peersB) continue;

      let shared = 0;
      for (const enode of peersA.keys()) {
        if (peersB.has(enode)) shared++;
      }
      if (shared === 0) continue;

      const unionSize = new Set([...peersA.keys(), ...peersB.keys()]).size;
      const strength = unionSize > 0 ? Math.round((shared / unionSize) * 100) : 0;
      edges.push({ source: a, target: b, sharedPeers: shared, strength });
    }
  }

  // Degree centrality
  const degreeMap = new Map<string, number>();
  fleetNodes.forEach((n) => degreeMap.set(n.id, 0));
  edges.forEach((e) => {
    degreeMap.set(e.source, (degreeMap.get(e.source) || 0) + 1);
    degreeMap.set(e.target, (degreeMap.get(e.target) || 0) + 1);
  });

  // Approximate betweenness: count shortest paths through each node
  const betweennessMap = new Map<string, number>();
  fleetNodes.forEach((n) => betweennessMap.set(n.id, 0));

  for (const source of nodeIds) {
    const dist = new Map<string, number>();
    const pred = new Map<string, string[]>();
    const sigma = new Map<string, number>();
    nodeIds.forEach((id) => {
      dist.set(id, Infinity);
      pred.set(id, []);
      sigma.set(id, 0);
    });
    dist.set(source, 0);
    sigma.set(source, 1);

    const queue = [source];
    const visited: string[] = [];
    while (queue.length > 0) {
      const v = queue.shift()!;
      visited.push(v);
      const neighbors = edges
        .filter((e) => e.source === v || e.target === v)
        .map((e) => (e.source === v ? e.target : e.source));

      for (const w of neighbors) {
        if (dist.get(w) === Infinity) {
          dist.set(w, dist.get(v)! + 1);
          queue.push(w);
        }
        if (dist.get(w) === dist.get(v)! + 1) {
          sigma.set(w, sigma.get(w)! + sigma.get(v)!);
          pred.get(w)!.push(v);
        }
      }
    }

    const delta = new Map<string, number>();
    nodeIds.forEach((id) => delta.set(id, 0));
    while (visited.length > 0) {
      const w = visited.pop()!;
      for (const v of pred.get(w) || []) {
        const contrib = (sigma.get(v)! / sigma.get(w)!) * (1 + delta.get(w)!);
        delta.set(v, delta.get(v)! + contrib);
      }
      if (w !== source) {
        betweennessMap.set(w, (betweennessMap.get(w) || 0) + delta.get(w)!);
      }
    }
  }

  // Normalize betweenness
  const maxBetweenness = Math.max(...betweennessMap.values(), 1);
  betweennessMap.forEach((val, key) => {
    betweennessMap.set(key, Math.round((val / maxBetweenness) * 100));
  });

  // Build nodes
  const nodes: PeerIntelligenceNode[] = fleetNodes.map((n) => {
    const degree = degreeMap.get(n.id) || 0;
    const betweenness = betweennessMap.get(n.id) || 0;
    const observedPeers = nodePeers.get(n.id)?.size || 0;
    const effectivePeers = Math.max(n.peerCount, observedPeers);
    const isolationRisk = effectivePeers < 2 ? 'high' : effectivePeers < 4 ? 'medium' : 'low';
    const geo = n.geo ?? getDemoFleetNodeGeo(n.name);
    return {
      id: n.id,
      name: n.name,
      clientType: n.clientType,
      role: n.role,
      peerCount: effectivePeers,
      degree,
      betweenness,
      isIsolated: degree === 0,
      isolationRisk,
      isFleet: true,
      geo,
    };
  });

  return { nodes, edges, nodePeers };
}

export function buildPeerAwareGraph(fleetNodes: FleetNode[], snapshots: PeerSnapshot[]) {
  // Group snapshots by fleet node, deduplicated by peer enode
  const nodePeers = new Map<string, Map<string, PeerSnapshot>>();
  snapshots.forEach((snap) => {
    if (!nodePeers.has(snap.nodeId)) {
      nodePeers.set(snap.nodeId, new Map());
    }
    if (!nodePeers.get(snap.nodeId)!.has(snap.peerEnode)) {
      nodePeers.get(snap.nodeId)!.set(snap.peerEnode, snap);
    }
  });

  const edges: PeerIntelligenceEdge[] = [];
  const fleetNodeIds = fleetNodes.map((n) => n.id);

  // Build shared-peer edges between fleet nodes (existing logic)
  for (let i = 0; i < fleetNodeIds.length; i++) {
    for (let j = i + 1; j < fleetNodeIds.length; j++) {
      const a = fleetNodeIds[i]!;
      const b = fleetNodeIds[j]!;
      const peersA = nodePeers.get(a);
      const peersB = nodePeers.get(b);
      if (!peersA || !peersB) continue;

      let shared = 0;
      for (const enode of peersA.keys()) {
        if (peersB.has(enode)) shared++;
      }
      if (shared === 0) continue;

      const unionSize = new Set([...peersA.keys(), ...peersB.keys()]).size;
      const strength = unionSize > 0 ? Math.round((shared / unionSize) * 100) : 0;
      edges.push({ source: a, target: b, sharedPeers: shared, strength, edgeType: 'shared-peer' });
    }
  }

  // Build peer nodes and fleet-to-peer edges
  const peerNodeMap = new Map<string, PeerIntelligenceNode>();
  const peerConnections = new Map<string, Set<string>>(); // peer enode -> fleet node ids

  nodePeers.forEach((peers, nodeId) => {
    peers.forEach((snap) => {
      const enode = snap.peerEnode;
      if (!enode) return;

      if (!peerConnections.has(enode)) {
        peerConnections.set(enode, new Set());
      }
      peerConnections.get(enode)!.add(nodeId);

      if (!peerNodeMap.has(enode)) {
        const shortName = enode.length > 24 ? `${enode.slice(0, 12)}...${enode.slice(-12)}` : enode;
        const snapshotGeo = snap.lat != null && snap.lng != null
          ? { lat: snap.lat, lng: snap.lng, country: snap.country, countryCode: snap.countryCode, city: snap.city }
          : null;
        const geo = snapshotGeo ?? snap.geo ?? getExternalPeerGeo(snap.remoteIp);
        peerNodeMap.set(enode, {
          id: enode,
          name: shortName,
          clientType: snap.clientType ?? 'unknown',
          role: 'peer',
          peerCount: 0,
          degree: 0,
          betweenness: 0,
          isIsolated: false,
          isolationRisk: 'low',
          isFleet: false,
          peerEnode: enode,
          subnet: cidrFromIp(snap.remoteIp),
          asn: snap.asn,
          geo,
        });
      }

      // Add fleet-to-peer edge
      edges.push({
        source: nodeId,
        target: enode,
        sharedPeers: 0,
        strength: 100,
        edgeType: 'direct-peer',
      });
    });
  });

  // Update peerCount for peer nodes based on number of fleet nodes they connect to
  peerNodeMap.forEach((peer) => {
    peer.peerCount = peerConnections.get(peer.id)?.size ?? 0;
  });

  const allNodeIds = [...fleetNodeIds, ...peerNodeMap.keys()];

  // Degree centrality
  const degreeMap = new Map<string, number>();
  allNodeIds.forEach((id) => degreeMap.set(id, 0));
  edges.forEach((e) => {
    degreeMap.set(e.source, (degreeMap.get(e.source) || 0) + 1);
    degreeMap.set(e.target, (degreeMap.get(e.target) || 0) + 1);
  });

  // Approximate betweenness centrality (Brandes) for all nodes
  const betweennessMap = new Map<string, number>();
  allNodeIds.forEach((id) => betweennessMap.set(id, 0));

  for (const source of allNodeIds) {
    const dist = new Map<string, number>();
    const pred = new Map<string, string[]>();
    const sigma = new Map<string, number>();
    allNodeIds.forEach((id) => {
      dist.set(id, Infinity);
      pred.set(id, []);
      sigma.set(id, 0);
    });
    dist.set(source, 0);
    sigma.set(source, 1);

    const queue = [source];
    const visited: string[] = [];
    while (queue.length > 0) {
      const v = queue.shift()!;
      visited.push(v);
      const neighbors = edges
        .filter((e) => e.source === v || e.target === v)
        .map((e) => (e.source === v ? e.target : e.source));

      for (const w of neighbors) {
        if (dist.get(w) === Infinity) {
          dist.set(w, dist.get(v)! + 1);
          queue.push(w);
        }
        if (dist.get(w) === dist.get(v)! + 1) {
          sigma.set(w, sigma.get(w)! + sigma.get(v)!);
          pred.get(w)!.push(v);
        }
      }
    }

    const delta = new Map<string, number>();
    allNodeIds.forEach((id) => delta.set(id, 0));
    while (visited.length > 0) {
      const w = visited.pop()!;
      for (const v of pred.get(w) || []) {
        const contrib = (sigma.get(v)! / sigma.get(w)!) * (1 + delta.get(w)!);
        delta.set(v, delta.get(v)! + contrib);
      }
      if (w !== source) {
        betweennessMap.set(w, (betweennessMap.get(w) || 0) + delta.get(w)!);
      }
    }
  }

  // Normalize betweenness
  const maxBetweenness = Math.max(...betweennessMap.values(), 1);
  betweennessMap.forEach((val, key) => {
    betweennessMap.set(key, Math.round((val / maxBetweenness) * 100));
  });

  // Build fleet nodes
  const fleetIntelligenceNodes: PeerIntelligenceNode[] = fleetNodes.map((n) => {
    const degree = degreeMap.get(n.id) || 0;
    const betweenness = betweennessMap.get(n.id) || 0;
    const observedPeers = nodePeers.get(n.id)?.size || 0;
    const effectivePeers = Math.max(n.peerCount, observedPeers);
    const isolationRisk = effectivePeers < 2 ? 'high' : effectivePeers < 4 ? 'medium' : 'low';
    const geo = n.geo ?? getDemoFleetNodeGeo(n.name);
    return {
      id: n.id,
      name: n.name,
      clientType: n.clientType,
      role: n.role,
      peerCount: effectivePeers,
      degree,
      betweenness,
      isIsolated: degree === 0,
      isolationRisk,
      isFleet: true,
      geo,
    };
  });

  // Update peer nodes with degree and betweenness
  peerNodeMap.forEach((peer) => {
    peer.degree = degreeMap.get(peer.id) || 0;
    peer.betweenness = betweennessMap.get(peer.id) || 0;
  });

  const peerIntelligenceNodes = Array.from(peerNodeMap.values());
  const allNodes = [...fleetIntelligenceNodes, ...peerIntelligenceNodes];

  return { fleetNodes: fleetIntelligenceNodes, peerNodes: peerIntelligenceNodes, allNodes, edges, nodePeers };
}

export function analyzeSubnets(
  fleetNodes: FleetNode[],
  nodePeers: Map<string, Map<string, PeerSnapshot>>
): SubnetGroup[] {
  const subnetMap = new Map<string, { peers: Set<string>; nodes: Set<string> }>();

  nodePeers.forEach((peers, nodeId) => {
    peers.forEach((snap) => {
      const cidr = cidrFromIp(snap.remoteIp);
      if (!cidr) return;
      if (!subnetMap.has(cidr)) {
        subnetMap.set(cidr, { peers: new Set(), nodes: new Set() });
      }
      subnetMap.get(cidr)!.peers.add(snap.peerEnode);
      subnetMap.get(cidr)!.nodes.add(nodeId);
    });
  });

  const groups: SubnetGroup[] = [];
  subnetMap.forEach((data, cidr) => {
    const peerCount = data.peers.size;
    const nodeCount = data.nodes.size;
    const totalNodes = fleetNodes.length || 1;
    const concentration = nodeCount / totalNodes;
    const risk = concentration > 0.5 ? 'high' : concentration > 0.25 ? 'medium' : 'low';
    groups.push({
      cidr,
      peerCount,
      nodeIds: Array.from(data.nodes),
      risk,
    });
  });

  return groups.sort((a, b) => b.peerCount - a.peerCount);
}

export function analyzeAsns(
  nodePeers: Map<string, Map<string, PeerSnapshot>>
): AsnGroup[] {
  const asnMap = new Map<string, { peers: Set<string>; nodes: Set<string> }>();

  nodePeers.forEach((peers, nodeId) => {
    peers.forEach((snap) => {
      const asn = snap.asn || 'Unknown';
      if (!asnMap.has(asn)) {
        asnMap.set(asn, { peers: new Set(), nodes: new Set() });
      }
      asnMap.get(asn)!.peers.add(snap.peerEnode);
      asnMap.get(asn)!.nodes.add(nodeId);
    });
  });

  const groups: AsnGroup[] = [];
  asnMap.forEach((data, asn) => {
    groups.push({
      asn,
      peerCount: data.peers.size,
      nodeIds: Array.from(data.nodes),
    });
  });

  return groups.sort((a, b) => b.peerCount - a.peerCount);
}

export function buildRisks(
  fleetNodes: PeerIntelligenceNode[],
  edges: PeerIntelligenceEdge[],
  subnets: SubnetGroup[],
  asns: AsnGroup[]
): PeerIntelligenceRisk[] {
  const risks: PeerIntelligenceRisk[] = [];

  // Isolation risks
  fleetNodes
    .filter((n) => n.isolationRisk === 'high' || n.isolationRisk === 'medium')
    .forEach((n) => {
      risks.push({
        type: 'isolation',
        severity: n.isolationRisk,
        nodeId: n.id,
        message:
          n.isolationRisk === 'high'
            ? `${n.name} has only ${n.peerCount} peer(s) — risk of network isolation`
            : `${n.name} has low peer count (${n.peerCount})`,
      });
    });

  // Dependency concentration (high degree nodes)
  const maxDegree = Math.max(...fleetNodes.map((n) => n.degree), 1);
  fleetNodes
    .filter((n) => n.degree > 0 && n.degree / maxDegree >= 0.5)
    .forEach((n) => {
      risks.push({
        type: 'concentration',
        severity: n.degree / maxDegree >= 0.75 ? 'high' : 'medium',
        nodeId: n.id,
        message: `${n.name} is a central bridge node (${n.degree} shared-peer connections)`,
      });
    });

  // Subnet concentration
  subnets
    .filter((s) => s.risk !== 'low')
    .forEach((s) => {
      risks.push({
        type: 'subnet',
        severity: s.risk,
        message: `Subnet ${s.cidr} hosts ${s.peerCount} peers across ${s.nodeIds.length} nodes — concentration risk`,
      });
    });

  // ASN concentration
  const totalAsnPeers = asns.reduce((sum, a) => sum + a.peerCount, 0) || 1;
  asns
    .filter((a) => a.peerCount / totalAsnPeers > 0.5)
    .forEach((a) => {
      risks.push({
        type: 'asn',
        severity: a.peerCount / totalAsnPeers > 0.75 ? 'high' : 'medium',
        message: `ASN ${a.asn} concentrates ${Math.round((a.peerCount / totalAsnPeers) * 100)}% of observed peers`,
      });
    });

  return risks.sort((a, b) => {
    const sevOrder = { high: 0, medium: 1, low: 2 };
    return sevOrder[a.severity] - sevOrder[b.severity];
  });
}

export function computeSummary(
  fleetNodes: PeerIntelligenceNode[],
  allNodes: PeerIntelligenceNode[],
  edges: PeerIntelligenceEdge[],
  subnets: SubnetGroup[],
  asns: AsnGroup[],
  risks: PeerIntelligenceRisk[]
) {
  const totalManagedNodes = fleetNodes.length;
  const totalObservedPeers = fleetNodes.reduce((sum, n) => sum + n.peerCount, 0);
  const avgPeersPerNode =
    totalManagedNodes > 0 ? Math.round((totalObservedPeers / totalManagedNodes) * 10) / 10 : 0;

  // Diversity scores: more groups = higher score
  const subnetDiversityScore = Math.min(
    100,
    Math.round((subnets.length / Math.max(totalManagedNodes, 1)) * 100)
  );
  const asnDiversityScore = Math.min(
    100,
    Math.round((asns.length / Math.max(totalManagedNodes, 1)) * 100)
  );

  // Dependency concentration: lower max degree relative to total possible = better
  const fleetEdges = edges.filter((e) => fleetNodes.some((n) => n.id === e.source) && fleetNodes.some((n) => n.id === e.target));
  const maxPossibleEdges = (totalManagedNodes * (totalManagedNodes - 1)) / 2 || 1;
  const dependencyConcentrationScore = Math.round(
    (1 - Math.min(fleetEdges.length, maxPossibleEdges) / maxPossibleEdges) * 100
  );

  // Isolation risk score based on high-severity isolation risks
  const isolationRiskScore = Math.min(
    100,
    Math.round(
      (risks.filter((r) => r.type === 'isolation' && r.severity === 'high').length /
        Math.max(totalManagedNodes, 1)) *
        100
    )
  );

  return {
    totalManagedNodes,
    totalObservedPeers,
    avgPeersPerNode,
    subnetDiversityScore,
    asnDiversityScore,
    dependencyConcentrationScore,
    isolationRiskScore,
  };
}
