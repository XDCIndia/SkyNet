export interface PeerIntelligenceNode {
  id: string;
  name: string;
  clientType: string;
  role: string;
  peerCount: number;
  degree: number;
  betweenness: number;
  isIsolated: boolean;
  isolationRisk: 'low' | 'medium' | 'high';
  isFleet: boolean;
  peerEnode?: string;
  subnet?: string | null;
  asn?: string | null;
  geo?: {
    lat: number;
    lng: number;
    country: string | null;
    countryCode: string | null;
    city: string | null;
  } | null;
}

export interface PeerIntelligenceEdge {
  source: string;
  target: string;
  sharedPeers: number;
  strength: number; // 0-100
  edgeType?: 'shared-peer' | 'direct-peer' | 'fleet-peer';
}

export interface SubnetGroup {
  cidr: string;
  peerCount: number;
  nodeIds: string[];
  risk: 'low' | 'medium' | 'high';
}

export interface AsnGroup {
  asn: string;
  peerCount: number;
  nodeIds: string[];
}

export interface PeerIntelligenceRisk {
  type: 'isolation' | 'concentration' | 'subnet' | 'asn';
  severity: 'low' | 'medium' | 'high';
  nodeId?: string;
  message: string;
}

export interface PeerIntelligenceResponse {
  generatedAt: string;
  summary: {
    totalManagedNodes: number;
    totalObservedPeers: number;
    avgPeersPerNode: number;
    subnetDiversityScore: number;
    asnDiversityScore: number;
    dependencyConcentrationScore: number;
    isolationRiskScore: number;
  };
  nodes: PeerIntelligenceNode[];
  edges: PeerIntelligenceEdge[];
  subnets: SubnetGroup[];
  asns: AsnGroup[];
  risks: PeerIntelligenceRisk[];
}

export interface PeerSnapshot {
  nodeId: string;
  peerEnode: string;
  remoteIp: string | null;
  clientType: string | null;
  asn: string | null;
  country: string | null;
  countryCode: string | null;
  city: string | null;
  lat: number | null;
  lng: number | null;
  geo?: {
    lat: number;
    lng: number;
    country: string | null;
    countryCode: string | null;
    city: string | null;
  } | null;
}

export function cidrFromIp(ip: string | null): string | null {
  if (!ip) return null;
  // IPv4 /24
  const parts = ip.split('.');
  if (parts.length === 4) {
    return `${parts[0]}.${parts[1]}.${parts[2]}.0/24`;
  }
  return null;
}

export function statusColor(status: 'low' | 'medium' | 'high'): string {
  if (status === 'high') return '#EF4444';
  if (status === 'medium') return '#F59E0B';
  return '#22C55E';
}

export function scoreToStatus(score: number): 'low' | 'medium' | 'high' {
  if (score >= 70) return 'low';
  if (score >= 40) return 'medium';
  return 'high';
}
