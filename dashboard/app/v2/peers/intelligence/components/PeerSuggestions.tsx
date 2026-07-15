'use client';

import { useEffect, useState } from 'react';
import { Lightbulb, Loader2, AlertCircle, Check } from 'lucide-react';

interface SuggestedPeer {
  nodeId: string;
  nodeName: string;
  enode: string | null;
  score: number;
  reason: string;
}

interface PeerSuggestionGroup {
  nodeId: string;
  nodeName: string;
  currentPeerCount: number;
  targetPeerCount: number;
  suggestedPeers: SuggestedPeer[];
}

export function PeerSuggestions() {
  const [suggestions, setSuggestions] = useState<PeerSuggestionGroup[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchSuggestions = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/v2/mesh/optimize', { method: 'POST', cache: 'no-store' });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `HTTP ${res.status}`);
      }
      const json = await res.json();
      setSuggestions(json.suggestions || []);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchSuggestions();
  }, []);

  if (loading) {
    return (
      <div className="flex items-center justify-center h-40">
        <Loader2 className="w-6 h-6 text-[var(--accent-blue)] animate-spin" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex items-center gap-2 p-4 rounded-xl bg-[rgba(239,68,68,0.1)] border border-[rgba(239,68,68,0.2)] text-[var(--critical)] text-sm">
        <AlertCircle className="w-4 h-4" />
        <span>{error}</span>
      </div>
    );
  }

  if (suggestions.length === 0) {
    return (
      <div className="flex items-center gap-2 p-4 rounded-xl bg-[rgba(16,185,129,0.1)] border border-[rgba(16,185,129,0.2)] text-[var(--success)] text-sm">
        <Check className="w-4 h-4" />
        <span>All nodes have healthy peer sets.</span>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Lightbulb className="w-5 h-5 text-[var(--warning)]" />
          <span className="font-semibold text-[var(--text-primary)]">Peer Optimization Suggestions</span>
        </div>
        <button
          onClick={fetchSuggestions}
          className="px-3 py-1.5 rounded-lg bg-[var(--bg-input)] border border-[var(--border-input)] text-[var(--text-secondary)] text-xs font-semibold hover:bg-[var(--bg-hover)] transition-colors"
        >
          Refresh
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {suggestions.map((group) => (
          <div
            key={group.nodeId}
            className="p-4 rounded-xl border border-[rgba(255,255,255,0.06)] bg-[rgba(255,255,255,0.02)]"
          >
            <div className="flex items-center justify-between mb-3">
              <span className="font-semibold text-[var(--text-primary)] text-sm">{group.nodeName}</span>
              <span className="text-xs text-[var(--text-secondary)]">
                {group.currentPeerCount} / {group.targetPeerCount} peers
              </span>
            </div>
            <div className="space-y-2">
              {group.suggestedPeers.slice(0, 5).map((peer) => (
                <div
                  key={peer.nodeId}
                  className="flex items-center justify-between p-2 rounded-lg bg-[rgba(255,255,255,0.03)]"
                >
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-[var(--text-primary)] truncate">{peer.nodeName}</div>
                    <div className="text-xs text-[var(--text-secondary)] truncate">{peer.reason}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    <div className="px-2 py-1 rounded-md text-xs font-bold bg-[rgba(16,185,129,0.15)] text-[var(--success)]">
                      {peer.score}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
