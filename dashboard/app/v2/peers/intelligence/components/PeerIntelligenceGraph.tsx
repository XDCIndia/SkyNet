'use client';

import { useEffect, useRef } from 'react';
import cytoscape from 'cytoscape';
import {
  PeerIntelligenceNode,
  PeerIntelligenceEdge,
} from '@/lib/types/peer-intelligence';

interface PeerGraphProps {
  nodes: PeerIntelligenceNode[];
  edges: PeerIntelligenceEdge[];
  onNodeClick?: (nodeId: string) => void;
}

const CLIENT_COLORS: Record<string, string> = {
  geth: '#0A84FF',
  erigon: '#FF9F0A',
  nethermind: '#BF5AF2',
  reth: '#30D158',
  xdc: '#0AD4FF',
  unknown: '#94A3B8',
};

function nodeColor(clientType: string) {
  return CLIENT_COLORS[clientType?.toLowerCase()] || CLIENT_COLORS.unknown;
}

function nodeSize(degree: number, maxDegree: number) {
  const base = 28;
  if (maxDegree === 0) return base;
  return base + (degree / maxDegree) * 32;
}

export function PeerIntelligenceGraph({ nodes, edges, onNodeClick }: PeerGraphProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const cyRef = useRef<cytoscape.Core | null>(null);

  useEffect(() => {
    if (!containerRef.current) return;

    if (cyRef.current) {
      cyRef.current.destroy();
    }

    const fleetNodes = nodes.filter((n) => n.isFleet);
    const peerNodes = nodes.filter((n) => !n.isFleet);
    const maxDegree = Math.max(...nodes.map((n) => n.degree), 1);
    const maxFleetDegree = Math.max(...fleetNodes.map((n) => n.degree), 1);

    const cyNodes: cytoscape.ElementDefinition[] = nodes.map((n) => ({
      data: {
        id: n.id,
        label: n.isFleet ? n.name : n.clientType !== 'unknown' ? n.clientType : 'peer',
        clientType: n.clientType,
        peerCount: n.peerCount,
        degree: n.degree,
        betweenness: n.betweenness,
        isolationRisk: n.isolationRisk,
        size: n.isFleet ? nodeSize(n.degree, maxFleetDegree) : 10 + (n.degree / maxDegree) * 14,
        color: n.isFleet ? nodeColor(n.clientType) : 'rgba(148, 163, 184, 0.65)',
        isFleet: n.isFleet,
      },
      classes: n.isFleet ? 'fleet' : 'peer',
    }));

    const cyEdges: cytoscape.ElementDefinition[] = edges.map((e, i) => ({
      data: {
        id: `e${i}`,
        source: e.source,
        target: e.target,
        sharedPeers: e.sharedPeers,
        strength: e.strength,
        edgeType: e.edgeType,
      },
      classes: e.edgeType === 'shared-peer' ? 'shared-peer' : 'direct-peer',
    }));

    const cy = cytoscape({
      container: containerRef.current,
      elements: [...cyNodes, ...cyEdges],
      style: [
        {
          selector: 'node',
          style: {
            width: 'data(size)',
            height: 'data(size)',
            'background-color': 'data(color)',
            'border-width': 2,
            'border-color': '#ffffff',
            label: 'data(label)',
            color: '#F8FAFC',
            'font-size': 11,
            'font-weight': 600,
            'text-valign': 'bottom',
            'text-halign': 'center',
            'text-margin-y': 8,
            'text-background-color': 'rgba(6,8,12,0.7)',
            'text-background-opacity': 1,
            'text-background-padding': '3px',
            'text-background-shape': 'roundrectangle',
            'transition-property': 'background-color, border-color, width, height',
            'transition-duration': 0.2,
          },
        },
        {
          selector: 'node.peer',
          style: {
            'border-width': 0,
            'background-opacity': 0.7,
            label: '',
          },
        },
        {
          selector: 'node.fleet',
          style: {
            'border-width': 3,
            'border-color': '#0AD4FF',
            'font-size': 12,
            'font-weight': 700,
          },
        },
        {
          selector: 'edge',
          style: {
            width: (ele: any) => Math.max(2, (ele.data('strength') / 100) * 8),
            'line-color': 'rgba(148,163,184,0.45)',
            'target-arrow-color': 'rgba(148,163,184,0.45)',
            'target-arrow-shape': 'none',
            'curve-style': 'bezier',
            label: (ele: any) => (ele.data('strength') >= 30 && ele.data('edgeType') === 'shared-peer' ? ele.data('sharedPeers') : ''),
            color: '#94A3B8',
            'font-size': 9,
            'text-background-color': 'rgba(6,8,12,0.7)',
            'text-background-opacity': 1,
            'text-background-padding': '2px',
            'text-background-shape': 'roundrectangle',
          },
        },
        {
          selector: 'edge.direct-peer',
          style: {
            'line-color': 'rgba(148,163,184,0.22)',
            width: 1,
          },
        },
        {
          selector: 'edge.shared-peer',
          style: {
            'line-color': 'rgba(10, 212, 255, 0.55)',
          },
        },
        {
          selector: '.highlighted',
          style: {
            'border-width': 4,
            'border-color': '#0AD4FF',
            'background-color': '#0AD4FF',
            width: 'data(size) * 1.3',
            height: 'data(size) * 1.3',
          },
        },
        {
          selector: '.dimmed',
          style: {
            opacity: 0.25,
          },
        },
      ],
      layout: {
        name: edges.length > 0 ? 'cose' : 'circle',
        padding: 24,
        animate: true,
        animationDuration: 500,
        componentSpacing: 100,
        nodeRepulsion: 4000,
        idealEdgeLength: 140,
        edgeElasticity: 80,
        nestingFactor: 5,
        gravity: 0.15,
        numIter: 1000,
        initialTemp: 200,
        coolingFactor: 0.95,
        minTemp: 1,
      } as any,
      minZoom: 0.3,
      maxZoom: 2.5,
      wheelSensitivity: 0.3,
    });

    cyRef.current = cy;

    cy.on('tap', 'node', (evt) => {
      const node = evt.target;
      onNodeClick?.(node.id());

      cy.nodes().removeClass('highlighted dimmed');
      cy.edges().removeClass('dimmed');
      node.addClass('highlighted');
      const neighbors = node.neighborhood();
      neighbors.addClass('highlighted');
      cy.nodes().not(node).not(neighbors).addClass('dimmed');
      cy.edges().not(neighbors.edges()).addClass('dimmed');
    });

    cy.on('tap', (evt) => {
      if (evt.target === cy) {
        cy.nodes().removeClass('highlighted dimmed');
        cy.edges().removeClass('dimmed');
        onNodeClick?.('');
      }
    });

    return () => {
      cy.destroy();
      cyRef.current = null;
    };
  }, [nodes, edges, onNodeClick]);

  return (
    <div className="relative w-full h-[520px] rounded-2xl border border-[rgba(77,178,255,0.18)] bg-[rgba(15,23,42,0.55)] overflow-hidden shadow-[0_4px_30px_rgba(0,0,0,0.4)]">
      <div className="absolute inset-x-0 top-0 h-0.5 bg-gradient-to-r from-transparent via-[var(--accent-blue)] to-transparent" />
      {edges.length > 0 && nodes.some((n) => n.isFleet) && edges.filter((e) => e.edgeType === 'shared-peer').length === 0 && (
        <div className="absolute top-4 left-4 z-10 px-3 py-1.5 rounded-lg bg-[rgba(245,158,11,0.12)] border border-[rgba(245,158,11,0.25)] text-[var(--warning)] text-xs font-semibold">
          No shared peer connections found between managed nodes
        </div>
      )}
      {edges.length === 0 && (
        <div className="absolute top-4 left-4 z-10 px-3 py-1.5 rounded-lg bg-[rgba(245,158,11,0.12)] border border-[rgba(245,158,11,0.25)] text-[var(--warning)] text-xs font-semibold">
          No peer connections observed
        </div>
      )}
      <div ref={containerRef} className="w-full h-full" />
    </div>
  );
}
