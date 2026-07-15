'use client';

import 'leaflet/dist/leaflet.css';

import { useEffect, useRef, useState, useMemo } from 'react';
import {
  PeerIntelligenceNode,
  PeerIntelligenceEdge,
} from '@/lib/types/peer-intelligence';
import { geoForLeaflet } from '@/lib/geo';
import { Loader2, AlertCircle } from 'lucide-react';

interface GlobeViewProps {
  nodes: PeerIntelligenceNode[];
  edges: PeerIntelligenceEdge[];
  onNodeClick?: (nodeId: string) => void;
}

interface GlobePoint {
  id: string;
  lat: number;
  lng: number;
  name: string;
  status: 'active' | 'syncing' | 'degraded' | 'offline' | 'peer';
  peerCount: number;
  size: number;
  color: string;
  isFleet: boolean;
  clientType?: string;
}

interface GlobeArc {
  startLat: number;
  startLng: number;
  endLat: number;
  endLng: number;
  color: string;
  strength: number;
  edgeType: string;
}

const CLIENT_COLORS = {
  geth: '#0A84FF',
  erigon: '#FF9F0A',
  nethermind: '#BF5AF2',
  reth: '#30D158',
  xdc: '#0AD4FF',
  unknown: '#94A3B8',
} as const;

function nodeStatus(node: PeerIntelligenceNode): GlobePoint['status'] {
  if (!node.isFleet) return 'peer';
  if (node.isolationRisk === 'high') return 'degraded';
  if (node.isolationRisk === 'medium') return 'syncing';
  return 'active';
}

function nodeColor(node: PeerIntelligenceNode): string {
  if (!node.isFleet) return 'rgba(148, 163, 184, 0.7)';
  switch ((node.clientType ?? 'unknown').toLowerCase()) {
    case 'geth': return CLIENT_COLORS.geth;
    case 'erigon': return CLIENT_COLORS.erigon;
    case 'nethermind': return CLIENT_COLORS.nethermind;
    case 'reth': return CLIENT_COLORS.reth;
    case 'xdc': return CLIENT_COLORS.xdc;
    default: return CLIENT_COLORS.unknown;
  }
}

function nodeSize(node: PeerIntelligenceNode): number {
  if (!node.isFleet) return 0.12;
  return Math.max(0.18, 0.25 + (node.peerCount / 20) * 0.15);
}

function hasValidGeo(node: PeerIntelligenceNode): boolean {
  return (
    node.geo != null &&
    typeof node.geo.lat === 'number' &&
    typeof node.geo.lng === 'number' &&
    !(node.geo.lat === 0 && node.geo.lng === 0)
  );
}

export function GlobeView({ nodes, edges, onNodeClick }: GlobeViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const leafletRef = useRef<L.Map | null>(null);
  const leafletModuleRef = useRef<any>(null);
  const leafletMarkersRef = useRef<L.CircleMarker[]>([]);
  const leafletPolylinesRef = useRef<L.Polyline[]>([]);
  const initStartedRef = useRef(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [showExternalPeers, setShowExternalPeers] = useState(true);

  const fleetNodes = useMemo(() => nodes.filter((n) => n.isFleet), [nodes]);
  const peerNodes = useMemo(() => nodes.filter((n) => !n.isFleet), [nodes]);
  const hasExternalPeers = useMemo(() => peerNodes.some(hasValidGeo), [peerNodes]);

  const points = useMemo((): GlobePoint[] => {
    const pts: GlobePoint[] = [];
    fleetNodes.forEach((n) => {
      if (!hasValidGeo(n)) return;
      pts.push({
        id: n.id,
        lat: n.geo!.lat,
        lng: n.geo!.lng,
        name: n.name,
        status: nodeStatus(n),
        peerCount: n.peerCount,
        size: nodeSize(n),
        color: nodeColor(n),
        isFleet: true,
        clientType: n.clientType,
      });
    });
    if (showExternalPeers) {
      peerNodes.forEach((n) => {
        if (!hasValidGeo(n)) return;
        pts.push({
          id: n.id,
          lat: n.geo!.lat,
          lng: n.geo!.lng,
          name: n.name,
          status: 'peer',
          peerCount: n.peerCount,
          size: nodeSize(n),
          color: nodeColor(n),
          isFleet: false,
          clientType: n.clientType,
        });
      });
    }
    return pts;
  }, [fleetNodes, peerNodes, showExternalPeers]);

  const arcs = useMemo((): GlobeArc[] => {
    const nodeMap = new Map(nodes.map((n) => [n.id, n]));
    const arcs: GlobeArc[] = [];
    edges.forEach((e) => {
      const src = nodeMap.get(e.source);
      const tgt = nodeMap.get(e.target);
      if (!src || !tgt || !hasValidGeo(src) || !hasValidGeo(tgt)) return;
      arcs.push({
        startLat: src.geo!.lat,
        startLng: src.geo!.lng,
        endLat: tgt.geo!.lat,
        endLng: tgt.geo!.lng,
        color:
          e.edgeType === 'shared-peer'
            ? 'rgba(10, 212, 255, 0.65)'
            : 'rgba(148, 163, 184, 0.35)',
        strength: e.strength,
        edgeType: e.edgeType || 'direct-peer',
      });
    });
    return arcs;
  }, [nodes, edges]);

  const selectedPoint = useMemo(
    () => points.find((p) => p.id === selectedNodeId) || null,
    [points, selectedNodeId]
  );

  const filteredArcs = useMemo(() => {
    if (!selectedNodeId) return arcs;
    return arcs.filter(
      (a) =>
        (a.startLat === selectedPoint?.lat && a.startLng === selectedPoint?.lng) ||
        (a.endLat === selectedPoint?.lat && a.endLng === selectedPoint?.lng)
    );
  }, [arcs, selectedNodeId, selectedPoint]);

  const filteredPoints = useMemo(() => {
    if (!selectedNodeId) return points;
    const connected = new Set<string>();
    connected.add(selectedNodeId);
    arcs.forEach((a) => {
      if (a.startLat === selectedPoint?.lat && a.startLng === selectedPoint?.lng) {
        const target = points.find((p) => p.lat === a.endLat && p.lng === a.endLng);
        if (target) connected.add(target.id);
      }
      if (a.endLat === selectedPoint?.lat && a.endLng === selectedPoint?.lng) {
        const source = points.find((p) => p.lat === a.startLat && p.lng === a.startLng);
        if (source) connected.add(source.id);
      }
    });
    return points.map((p) => ({ ...p, dimmed: !connected.has(p.id) }));
  }, [points, selectedNodeId, arcs, selectedPoint]);

  function updateLeaflet() {
    const map = leafletRef.current;
    const leaflet = leafletModuleRef.current;
    if (!map || !leaflet) return;

    leafletMarkersRef.current.forEach((m) => {
      try { m.removeFrom(map); } catch {}
    });
    leafletMarkersRef.current = [];

    leafletPolylinesRef.current.forEach((pl) => {
      try { pl.removeFrom(map); } catch {}
    });
    leafletPolylinesRef.current = [];

    const markers = new Map<string, L.CircleMarker>();
    filteredPoints.forEach((p) => {
      const geo = geoForLeaflet({ lat: p.lat, lng: p.lng, country: null, countryCode: null, city: null });
      const marker = leaflet.circleMarker([geo.lat, geo.lng], {
        radius: p.isFleet ? 8 : 5,
        fillColor: p.color,
        color: p.color,
        weight: 2,
        opacity: 1,
        fillOpacity: 0.8,
      }).addTo(map);

      marker.bindPopup(
        `<div style="font-family:Inter,sans-serif;min-width:150px;">
          <b style="color:#3b82f6;">${p.name}</b><br/>
          ${p.isFleet ? `Status: ${p.status}<br/>` : ''}
          Peers: ${p.peerCount}
        </div>`
      );

      marker.on('click', () => {
        setSelectedNodeId(p.id);
        onNodeClick?.(p.id);
      });

      leafletMarkersRef.current.push(marker);
      markers.set(p.id, marker);
    });

    arcs.forEach((a) => {
      const source = filteredPoints.find((p) => p.lat === a.startLat && p.lng === a.startLng);
      const target = filteredPoints.find((p) => p.lat === a.endLat && p.lng === a.endLng);
      if (!source || !target) return;
      const sGeo = geoForLeaflet({ lat: source.lat, lng: source.lng, country: null, countryCode: null, city: null });
      const tGeo = geoForLeaflet({ lat: target.lat, lng: target.lng, country: null, countryCode: null, city: null });
      const pl = leaflet.polyline(
        [
          [sGeo.lat, sGeo.lng],
          [tGeo.lat, tGeo.lng],
        ],
        {
          color: a.color,
          weight: a.edgeType === 'shared-peer' ? 2 : 1,
          opacity: 0.6,
        }
      ).addTo(map);
      leafletPolylinesRef.current.push(pl);
    });
  }

  async function initLeaflet() {
    if (!containerRef.current || leafletRef.current || initStartedRef.current) return;
    initStartedRef.current = true;
    const container = containerRef.current;
    container.innerHTML = '';
    const mapDiv = document.createElement('div');
    mapDiv.style.width = '100%';
    mapDiv.style.height = '100%';
    container.appendChild(mapDiv);

    try {
      const leafletModule = await import('leaflet');
      const L = (leafletModule as any).default || leafletModule;
      leafletModuleRef.current = L;

      const map = L.map(mapDiv, {
        center: [20, 0],
        zoom: 2,
        minZoom: 1,
        maxZoom: 8,
        worldCopyJump: true,
      });

      L.tileLayer('https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png', {
        attribution: '&copy; <a href="https://carto.com/">CARTO</a>',
        subdomains: 'abcd',
        maxZoom: 19,
      }).addTo(map);

      leafletRef.current = map;
      updateLeaflet();
      setError(null);
      setLoading(false);
    } catch (err: any) {
      console.error('Leaflet init failed:', err);
      setError('Failed to initialize globe or map.');
      setLoading(false);
    }
  }

  useEffect(() => {
    if (!containerRef.current) return;
    setLoading(true);
    initLeaflet();

    const handleResize = () => {
      leafletRef.current?.invalidateSize();
    };

    window.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
      leafletRef.current?.remove();
      leafletRef.current = null;
      leafletModuleRef.current = null;
      initStartedRef.current = false;
      if (containerRef.current) {
        containerRef.current.innerHTML = '';
      }
    };
  }, []);

  useEffect(() => {
    if (leafletRef.current) {
      updateLeaflet();
    }
  }, [filteredPoints, filteredArcs]);

  return (
    <div className="relative w-full h-[580px] rounded-2xl border border-[rgba(77,178,255,0.18)] bg-[rgba(15,23,42,0.55)] overflow-hidden shadow-[0_4px_30px_rgba(0,0,0,0.4)]">
      <div className="absolute inset-x-0 top-0 h-0.5 bg-gradient-to-r from-transparent via-[var(--accent-blue)] to-transparent" />
      
      <div className="absolute top-4 left-4 z-10 flex flex-col gap-2">
        <div className="px-3 py-1.5 rounded-lg bg-[rgba(6,8,12,0.8)] border border-[rgba(255,255,255,0.08)] text-[var(--text-secondary)] text-xs font-semibold">
          🗺️ 2D Map Fallback
        </div>
        {hasExternalPeers && (
          <button
            onClick={() => setShowExternalPeers((v) => !v)}
            className="px-3 py-1.5 rounded-lg bg-[rgba(6,8,12,0.8)] border border-[rgba(255,255,255,0.08)] text-[var(--text-secondary)] text-xs font-semibold hover:bg-[rgba(255,255,255,0.05)] transition-colors"
          >
            {showExternalPeers ? 'Hide External Peers' : 'Show External Peers'}
          </button>
        )}
      </div>

      {selectedNodeId && (
        <div className="absolute top-4 right-4 z-10 px-3 py-1.5 rounded-lg bg-[rgba(10,212,255,0.12)] border border-[rgba(10,212,255,0.25)] text-[var(--accent-blue)] text-xs font-semibold">
          Selected: {nodes.find((n) => n.id === selectedNodeId)?.name}
          <button
            onClick={() => {
              setSelectedNodeId(null);
              onNodeClick?.('');
            }}
            className="ml-2 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
          >
            ✕
          </button>
        </div>
      )}

      {loading && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-4 bg-[rgba(6,8,12,0.7)] backdrop-blur-sm">
          <Loader2 className="w-8 h-8 text-[var(--accent-blue)] animate-spin" />
          <span className="text-[var(--text-secondary)]">Initializing map…</span>
        </div>
      )}

      {error && (
        <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-4 bg-[rgba(6,8,12,0.7)] backdrop-blur-sm">
          <AlertCircle className="w-10 h-10 text-[var(--critical)]" />
          <div className="text-[var(--text-primary)] font-semibold">{error}</div>
        </div>
      )}

      <div ref={containerRef} className="w-full h-full" />
    </div>
  );
}
