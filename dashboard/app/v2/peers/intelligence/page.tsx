'use client';

import { useEffect, useState, useCallback } from 'react';
import { Network, Loader2, AlertCircle, Globe, Share2, Lightbulb } from 'lucide-react';
import { PeerIntelligenceResponse } from '@/lib/types/peer-intelligence';
import { PeerIntelligenceGraph } from './components/PeerIntelligenceGraph';
import { GlobeView } from './components/GlobeView';
import { LiveStatsOverlay } from './components/LiveStatsOverlay';
import { DistributionCharts } from './components/DistributionCharts';
import { DiversityCards } from './components/DiversityCards';
import { RiskPanel } from './components/RiskPanel';
import { PeerSuggestions } from './components/PeerSuggestions';
import { PeerStabilityTable } from './components/PeerStabilityTable';

export default function PeerIntelligencePage() {
  const [data, setData] = useState<PeerIntelligenceResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'globe' | 'topology' | 'risks' | 'suggestions' | 'table'>('globe');
  const [network, setNetwork] = useState<'all' | 'mainnet' | 'apothem'>('all');

  const fetchData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const url = new URL('/api/v2/peers/intelligence', window.location.origin);
      if (network !== 'all') url.searchParams.set('network', network);
      const res = await fetch(url.toString(), { cache: 'no-store' });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      const json: PeerIntelligenceResponse = await res.json();
      setData(json);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [network]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  if (loading) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] gap-4">
        <Loader2 className="w-8 h-8 text-[var(--accent-blue)] animate-spin" />
        <span className="text-[var(--text-secondary)]">Analyzing peer mesh…</span>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] gap-4">
        <AlertCircle className="w-10 h-10 text-[var(--critical)]" />
        <div className="text-[var(--text-primary)] font-semibold">Failed to load peer intelligence</div>
        <div className="text-[var(--text-secondary)] text-sm">{error || 'Unknown error'}</div>
        <button
          onClick={fetchData}
          className="px-4 py-2 rounded-lg bg-[var(--accent-blue)] text-white text-sm font-bold hover:opacity-90 transition-opacity"
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="pb-24">
      <style>{`
        .intel-tab {
          padding: 8px 16px;
          border-radius: 10px;
          font-size: 13px;
          font-weight: 700;
          border: 1px solid transparent;
          transition: all 0.2s;
          cursor: pointer;
          display: flex;
          align-items: center;
          gap: 6px;
        }
        .intel-tab.active {
          background: var(--bg-active);
          border-color: var(--accent-blue);
          color: var(--accent-blue);
        }
        .intel-tab:not(.active) {
          background: var(--bg-input);
          border-color: var(--border-input);
          color: var(--text-secondary);
        }
        .intel-tab:not(.active):hover {
          background: var(--bg-hover);
          color: var(--text-primary);
        }
      `}</style>

      <div className="flex flex-wrap items-start justify-between gap-4 mb-6">
        <div>
          <div className="flex items-center gap-3 mb-2">
            <div className="p-2 rounded-xl bg-[var(--bg-active)] border border-[var(--border-blue-glow)]">
              <Network className="w-6 h-6 text-[var(--accent-blue)]" />
            </div>
            <h1 className="text-3xl font-extrabold tracking-tight text-gradient">Peer Intelligence Graph</h1>
          </div>
          <p className="text-sm text-[var(--text-secondary)]">
            Network topology, dependency concentration, subnet/ASN diversity, and isolation risks.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <select
            value={network}
            onChange={(e) => setNetwork(e.target.value as any)}
            className="px-3 py-2 rounded-lg bg-[var(--bg-input)] border border-[var(--border-input)] text-[var(--text-primary)] text-sm font-semibold outline-none focus:border-[var(--accent-blue)]"
          >
            <option value="all">All Networks</option>
            <option value="mainnet">Mainnet</option>
            <option value="apothem">Apothem</option>
          </select>
          <button
            onClick={fetchData}
            className="px-4 py-2 rounded-lg bg-[var(--bg-input)] border border-[var(--border-input)] text-[var(--text-secondary)] text-sm font-semibold hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors"
          >
            Refresh
          </button>
        </div>
      </div>

      <DiversityCards summary={data.summary} />
      <LiveStatsOverlay data={data} />
      <DistributionCharts nodes={data.nodes} />

      <div className="flex gap-2 mt-6 mb-4">
        {[
          { id: 'globe', label: 'Globe', icon: Globe },
          { id: 'topology', label: 'Topology', icon: Share2 },
          { id: 'risks', label: `Risks (${data.risks.length})`, icon: AlertCircle },
          { id: 'suggestions', label: 'Suggestions', icon: Lightbulb },
          { id: 'table', label: 'Node Table', icon: Network },
        ].map((tab) => {
          const Icon = tab.icon;
          return (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id as any)}
              className={`intel-tab ${activeTab === tab.id ? 'active' : ''}`}
            >
              <Icon className="w-4 h-4" />
              {tab.label}
            </button>
          );
        })}
      </div>

      {activeTab === 'globe' && (
        <div className="animate-fade-in">
          <GlobeView
            nodes={data.nodes}
            edges={data.edges}
            onNodeClick={setSelectedNodeId}
          />
          {selectedNodeId && (
            <div className="mt-4 text-sm text-[var(--text-secondary)]">
              Selected: <span className="text-[var(--text-primary)] font-semibold">
                {data.nodes.find((n) => n.id === selectedNodeId)?.name}
              </span>
            </div>
          )}
        </div>
      )}

      {activeTab === 'topology' && (
        <div className="animate-fade-in">
          <PeerIntelligenceGraph
            nodes={data.nodes}
            edges={data.edges}
            onNodeClick={setSelectedNodeId}
          />
          {selectedNodeId && (
            <div className="mt-4 text-sm text-[var(--text-secondary)]">
              Selected: <span className="text-[var(--text-primary)] font-semibold">
                {data.nodes.find((n) => n.id === selectedNodeId)?.name}
              </span>
            </div>
          )}
        </div>
      )}

      {activeTab === 'risks' && (
        <div className="animate-fade-in">
          <RiskPanel risks={data.risks} hasEdges={data.edges.length > 0} />
        </div>
      )}

      {activeTab === 'suggestions' && (
        <div className="animate-fade-in">
          <PeerSuggestions />
        </div>
      )}

      {activeTab === 'table' && (
        <div className="animate-fade-in">
          <PeerStabilityTable
            nodes={data.nodes}
            selectedNodeId={selectedNodeId}
            onSelectNode={setSelectedNodeId}
          />
        </div>
      )}
    </div>
  );
}
