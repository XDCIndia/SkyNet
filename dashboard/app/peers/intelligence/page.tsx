'use client';

import { useEffect, useState } from 'react';
import { Network, Loader2, AlertCircle } from 'lucide-react';
import DashboardLayout from '@/components/DashboardLayout';
import { PeerIntelligenceResponse } from '@/lib/types/peer-intelligence';
import { PeerIntelligenceGraph } from '@/app/v2/peers/intelligence/components/PeerIntelligenceGraph';
import { DiversityCards } from '@/app/v2/peers/intelligence/components/DiversityCards';
import { RiskPanel } from '@/app/v2/peers/intelligence/components/RiskPanel';
import { PeerStabilityTable } from '@/app/v2/peers/intelligence/components/PeerStabilityTable';

export default function PeerIntelligenceClassicPage() {
  const [data, setData] = useState<PeerIntelligenceResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'graph' | 'risks' | 'table'>('graph');

  const fetchData = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/v2/peers/intelligence', { cache: 'no-store' });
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
  };

  useEffect(() => {
    fetchData();
  }, []);

  if (loading) {
    return (
      <DashboardLayout>
        <div className="flex flex-col items-center justify-center min-h-[60vh] gap-4">
          <Loader2 className="w-8 h-8 text-[var(--accent-blue)] animate-spin" />
          <span className="text-[var(--text-secondary)]">Analyzing peer mesh…</span>
        </div>
      </DashboardLayout>
    );
  }

  if (error || !data) {
    return (
      <DashboardLayout>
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
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout>
      <style>{`
        .intel-tab {
          padding: 8px 16px;
          border-radius: 10px;
          font-size: 13px;
          font-weight: 700;
          border: 1px solid transparent;
          transition: all 0.2s;
          cursor: pointer;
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
        <button
          onClick={fetchData}
          className="px-4 py-2 rounded-lg bg-[var(--bg-input)] border border-[var(--border-input)] text-[var(--text-secondary)] text-sm font-semibold hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors"
        >
          Refresh
        </button>
      </div>

      <DiversityCards summary={data.summary} />

      <div className="flex gap-2 mt-6 mb-4">
        {[
          { id: 'graph', label: 'Topology Graph' },
          { id: 'risks', label: `Risks (${data.risks.length})` },
          { id: 'table', label: 'Node Table' },
        ].map((tab) => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id as any)}
            className={`intel-tab ${activeTab === tab.id ? 'active' : ''}`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {activeTab === 'graph' && (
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

      {activeTab === 'table' && (
        <div className="animate-fade-in">
          <PeerStabilityTable
            nodes={data.nodes}
            selectedNodeId={selectedNodeId}
            onSelectNode={setSelectedNodeId}
          />
        </div>
      )}
    </DashboardLayout>
  );
}
