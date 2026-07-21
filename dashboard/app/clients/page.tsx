'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import type { FingerprintState } from '@/services/client-fingerprint';
import AgreementBanner from '@/components/clients/AgreementBanner';
import ClientCard from '@/components/clients/ClientCard';
import { Fingerprint, RefreshCw, AlertTriangle } from 'lucide-react';

const REFRESH_MS = 10000;

export default function ClientsPage() {
  const [state, setState] = useState<FingerprintState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/clients/fingerprint', { cache: 'no-store' });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || `HTTP ${res.status}`);
      setState(json.data);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(load, REFRESH_MS);
    return () => clearInterval(t);
  }, [load]);

  const majorityHash = useMemo(() => {
    if (!state) return null;
    const counts = new Map<string, number>();
    for (const c of state.clients) {
      if (c.confirmedHash) {
        const h = c.confirmedHash.toLowerCase();
        counts.set(h, (counts.get(h) || 0) + 1);
      }
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  }, [state]);

  return (
    <DashboardLayout>
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-12 h-12 rounded-2xl bg-[var(--accent-blue-glow)] flex items-center justify-center text-[var(--accent-blue)]">
              <Fingerprint className="w-6 h-6" />
            </div>
            <div>
              <h1 className="text-2xl font-bold text-[var(--text-primary)]">
                Cross-Client Consensus Fingerprint
              </h1>
              <p className="text-sm text-[var(--text-secondary)]">
                Do Geth, Erigon, Nethermind and Reth all see the same chain?
              </p>
            </div>
          </div>
          <button
            onClick={load}
            className="p-2 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 transition-colors"
            title="Refresh"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {error && !state && (
          <div className="card-xdc border border-red-500/30 bg-red-500/5">
            <div className="flex items-center gap-3">
              <AlertTriangle className="w-5 h-5 text-red-400" />
              <p className="text-sm text-[var(--text-primary)]">{error}</p>
            </div>
          </div>
        )}

        {state && (
          <>
            <AgreementBanner state={state} />

            <div className="grid md:grid-cols-2 gap-6">
              {state.clients.map((client) => (
                <ClientCard
                  key={client.name}
                  client={client}
                  majorityHash={majorityHash}
                  referenceBlock={state.referenceBlock}
                />
              ))}
            </div>

            <div className="grid lg:grid-cols-2 gap-6">
              {/* Fleet distribution */}
              <div className="card-xdc">
                <h2 className="text-sm font-semibold text-[var(--text-secondary)] uppercase tracking-wide mb-4">
                  Fleet Client Distribution
                </h2>
                {state.fleetDistribution.length > 0 ? (
                  <div className="space-y-3">
                    {state.fleetDistribution.map((d) => {
                      const total = state.fleetDistribution.reduce((s, x) => s + x.count, 0) || 1;
                      const pct = Math.round((d.count / total) * 100);
                      return (
                        <div key={d.clientType}>
                          <div className="flex justify-between text-xs text-[var(--text-secondary)] mb-1">
                            <span className="capitalize">{d.clientType}</span>
                            <span className="font-mono-nums">{d.count} · {pct}%</span>
                          </div>
                          <div className="h-2 rounded-full bg-white/5 overflow-hidden">
                            <div
                              className="h-full rounded-full bg-[var(--accent-blue)]"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-sm text-[var(--text-secondary)]">No registered fleet nodes.</p>
                )}
              </div>

              {/* Recent divergences */}
              <div className="card-xdc">
                <h2 className="text-sm font-semibold text-[var(--text-secondary)] uppercase tracking-wide mb-4">
                  Divergence Incidents (24h)
                </h2>
                {state.recentDivergences.length > 0 ? (
                  <div className="space-y-2">
                    {state.recentDivergences.map((d) => (
                      <div key={d.id} className="p-3 rounded-lg bg-red-500/5 border border-red-500/20">
                        <div className="flex items-center justify-between">
                          <span className="text-sm font-medium text-red-400">{d.title}</span>
                          <span className="text-xs text-[var(--text-secondary)]">{d.severity}</span>
                        </div>
                        <div className="text-xs text-[var(--text-secondary)] mt-1">
                          {new Date(d.detectedAt).toLocaleString()} · {d.status}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="flex items-center gap-2 text-sm text-[var(--text-secondary)]">
                    <span className="w-2 h-2 rounded-full bg-emerald-400" />
                    No divergence incidents in the last 24 hours.
                  </div>
                )}
              </div>
            </div>

            <div className="text-xs text-[var(--text-secondary)] pb-2">
              Checked {new Date(state.checkedAt).toLocaleTimeString()} · refreshes every 10s ·
              hashes compared {state.confirmationDepth} blocks behind the head
            </div>
          </>
        )}

        {loading && !state && !error && <div className="card-xdc animate-pulse h-48" />}
      </div>
    </DashboardLayout>
  );
}
