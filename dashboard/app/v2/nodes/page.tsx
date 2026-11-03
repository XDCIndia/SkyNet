'use client';

import { useState, useCallback, useMemo } from 'react';
import Link from 'next/link';
import { useVisibilityPolling } from '@/lib/hooks/useVisibilityPolling';
import { useDebounce } from '@/lib/hooks/useDebounce';
import { ErrorState } from '@/components/ui';
import { statusColor, resourceColor, clientColor, timeAgo, fetchErrorMessage } from '@/lib/v2-helpers';

interface Node {
  id: string;
  name: string;
  host: string;
  clientType: string;
  clientVersion: string;
  nodeType: string;
  status: string;
  blockHeight: number;
  peakBlock: number;
  fleetMaxBlock: number;
  syncPercent: number;
  peerCount: number;
  cpuPercent: number;
  memoryPercent: number;
  diskPercent: number;
  lastSeen: string;
  network: string;
  stallHours: number;
  blockDiff: number;
  prevBlock: number;
  os_info?: any;
}

function MiniBar({ value, color }: { value: number; color: string }) {
  return (
    <div style={{ flex: 1 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 2 }}>
        <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}></span>
        <span style={{ fontSize: 12, color, fontWeight: 600 }}>{Math.round(value)}%</span>
      </div>
      <div style={{ height: 3, background: 'var(--bg-input)', borderRadius: 2, overflow: 'hidden' }}>
        <div style={{ height: '100%', width: `${Math.min(value, 100)}%`, background: color, borderRadius: 2 }} />
      </div>
    </div>
  );
}

export default function V2NodesPage() {
  const [nodes, setNodes] = useState<Node[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebounce(search, 300);
  const [filterStatus, setFilterStatus] = useState('all');
  const [filterClient, setFilterClient] = useState('all');
  const [filterNetwork, setFilterNetwork] = useState('all');
  const [sortBy, setSortBy] = useState<'name' | 'blockHeight' | 'syncPercent'>('blockHeight');
  const [error, setError] = useState<string | null>(null);

  const fetchNodes = useCallback(async () => {
    try {
      setError(null);
      const res = await fetch('/api/v1/fleet/status', { cache: 'no-store' });
      if (!res.ok) throw new Error(`Fleet status request failed (${res.status})`);
      const data = await res.json();
      if (data.success) {
        setNodes(data.data?.nodes || []);
      } else {
        setError(data.error || 'Failed to load nodes');
      }
    } catch (e) {
      setError(fetchErrorMessage(e, 'Failed to load nodes'));
    } finally {
      setLoading(false);
    }
  }, []);

  useVisibilityPolling(fetchNodes, 15000);

  const stats = useMemo(() => ({
    total: nodes.length,
    healthy: nodes.filter(n => n.status === 'healthy').length,
    syncing: nodes.filter(n => n.status === 'syncing').length,
    offline: nodes.filter(n => n.status === 'offline').length,
  }), [nodes]);

  const clientTypes = useMemo(() => [...new Set(nodes.map(n => n.clientType))], [nodes]);
  const networks = useMemo(() => [...new Set(nodes.map(n => n.network))], [nodes]);

  const filtered = useMemo(() => {
    let r = nodes;
    if (debouncedSearch) r = r.filter(n => n.name.toLowerCase().includes(debouncedSearch.toLowerCase()) || n.host?.toLowerCase().includes(debouncedSearch.toLowerCase()));
    if (filterStatus !== 'all') r = r.filter(n => n.status === filterStatus);
    if (filterClient !== 'all') r = r.filter(n => n.clientType === filterClient);
    if (filterNetwork !== 'all') r = r.filter(n => n.network === filterNetwork);
    return [...r].sort((a, b) => {
      if (sortBy === 'name') return a.name.localeCompare(b.name);
      if (sortBy === 'syncPercent') return b.syncPercent - a.syncPercent;
      return b.blockHeight - a.blockHeight;
    });
  }, [nodes, debouncedSearch, filterStatus, filterClient, filterNetwork, sortBy]);

  const statCards = [
    { label: 'TOTAL NODES', value: stats.total, color: 'var(--accent-blue)', sub: 'fleet nodes' },
    { label: 'HEALTHY', value: stats.healthy, color: 'var(--success)', sub: `${stats.total ? ((stats.healthy / stats.total) * 100).toFixed(0) : 0}% of fleet` },
    { label: 'SYNCING', value: stats.syncing, color: 'var(--warning)', sub: 'catching up' },
    { label: 'OFFLINE', value: stats.offline, color: 'var(--critical)', sub: 'needs attention' },
  ];

  if (loading) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: '60vh' }}>
        <div style={{ width: 36, height: 36, borderRadius: '50%', border: '2px solid rgba(255,255,255,0.05)', borderTop: '2px solid rgba(0,212,255,0.8)', animation: 'spin 0.8s linear infinite' }} />
      </div>
    );
  }

  // Full-page error only when there is no data to show; with stale data a
  // banner (below) keeps the last good snapshot visible while retrying.
  if (error && nodes.length === 0) {
    return (
      <div className="glass-card" style={{ marginTop: 24 }}>
        <ErrorState
          title="Unable to load nodes"
          message={error}
          onRetry={fetchNodes}
        />
      </div>
    );
  }

  return (
    <div>
      {/* Stale-data error banner: last good snapshot stays visible, retry offered */}
      {error && (
        <div role="alert" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, padding: '10px 14px', marginBottom: 14, borderRadius: 10, background: 'rgba(255,69,58,0.08)', border: '1px solid rgba(255,69,58,0.25)', flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, color: 'var(--critical)' }}>Unable to refresh nodes: {error}. Showing last known data.</span>
          <button onClick={fetchNodes}
            style={{ padding: '5px 12px', borderRadius: 8, background: 'rgba(255,69,58,0.1)', border: '1px solid rgba(255,69,58,0.3)', color: 'var(--critical)', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>
            ↺ Retry
          </button>
        </div>
      )}
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 24, flexWrap: 'wrap', gap: 12, opacity: 1 }}>
        <div>
          <h1 style={{ fontSize: 24, fontWeight: 800, letterSpacing: '-0.04em', background: 'linear-gradient(135deg,white 60%,rgba(0,212,255,0.6))', WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent', margin: 0 }}>Fleet Nodes</h1>
          <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>{nodes.length} nodes monitored · auto-refresh 15s</p>
        </div>
        <button onClick={fetchNodes} style={{ padding: '8px 16px', borderRadius: 10, background: 'rgba(0,212,255,0.08)', border: '1px solid rgba(0,212,255,0.2)', color: 'var(--accent-blue)', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>
          ↺ Refresh
        </button>
      </div>

      {/* Stat Cards */}
      <div className="v2-grid-4" style={{ marginBottom: 20 }}>
        {statCards.map((c, i) => (
          <div key={c.label} className="glass-card" style={{ padding: 20, animationDelay: `${i * 0.05}s` }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', letterSpacing: '.1em', marginBottom: 8 }}>{c.label}</div>
            <div style={{ fontSize: 28, fontWeight: 800, letterSpacing: '-0.04em', color: c.color }}>{c.value}</div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>{c.sub}</div>
          </div>
        ))}
      </div>

      {/* Filters */}
      <div className="glass-card" style={{ padding: '14px 16px', marginBottom: 16, animationDelay: '0.2s' }}>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
          <input
            value={search} onChange={e => setSearch(e.target.value)}
            placeholder="Search nodes..."
            style={{ flex: 1, minWidth: 160, padding: '7px 12px', borderRadius: 8, background: 'var(--bg-input)', border: '1px solid rgba(255,255,255,0.08)', color: 'var(--text-primary)', fontSize: 12, outline: 'none' }}
          />
          {[
            { label: 'Status', val: filterStatus, set: setFilterStatus, opts: ['all', 'healthy', 'syncing', 'degraded', 'offline'] },
            { label: 'Client', val: filterClient, set: setFilterClient, opts: ['all', ...clientTypes] },
            { label: 'Network', val: filterNetwork, set: setFilterNetwork, opts: ['all', ...networks] },
          ].map(f => (
            <select key={f.label} value={f.val} onChange={e => f.set(e.target.value)}
              style={{ padding: '7px 10px', borderRadius: 8, background: 'var(--bg-input)', border: '1px solid rgba(255,255,255,0.08)', color: 'var(--text-secondary)', fontSize: 12, outline: 'none' }}>
              {f.opts.map(o => <option key={o} value={o}>{o === 'all' ? `All ${f.label}` : o}</option>)}
            </select>
          ))}
          <select value={sortBy} onChange={e => setSortBy(e.target.value as any)}
            style={{ padding: '7px 10px', borderRadius: 8, background: 'var(--bg-input)', border: '1px solid rgba(255,255,255,0.08)', color: 'var(--text-secondary)', fontSize: 12, outline: 'none' }}>
            <option value="blockHeight">Sort: Block Height</option>
            <option value="syncPercent">Sort: Sync %</option>
            <option value="name">Sort: Name</option>
          </select>
        </div>
      </div>

      {/* Node Grid */}
      <div className="v2-nodes-grid">
        {filtered.map((node, i) => {
          const sc = statusColor(node.status);
          const cc = clientColor(node.clientType);
          return (
            <Link key={node.id} href={`/v2/nodes/${node.id}`} style={{ textDecoration: 'none' }}>
              <div className="glass-card" style={{ padding: 18, animationDelay: `${0.25 + i * 0.03}s`, cursor: 'pointer' }}>
                {/* Header row */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 12 }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-primary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{node.name}</div>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2, fontFamily: "'JetBrains Mono',monospace" }}>{node.host}</div>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0, marginLeft: 8 }}>
                    <div style={{ width: 7, height: 7, borderRadius: '50%', background: sc, boxShadow: `0 0 6px ${sc}`, animation: node.status !== 'healthy' ? 'pulse 2s ease infinite' : 'none' }} />
                    <span style={{ fontSize: 12, fontWeight: 700, color: sc, textTransform: 'uppercase', letterSpacing: '.06em' }}>{node.status}</span>
                  </div>
                </div>

                {/* Client + network */}
                <div style={{ display: 'flex', gap: 6, marginBottom: 12 }}>
                  <span style={{ fontSize: 12, fontWeight: 700, padding: '2px 8px', borderRadius: 6, background: `${cc}18`, color: cc, border: `1px solid ${cc}30`, textTransform: 'capitalize' }}>
                    {node.clientType}
                  </span>
                  <span style={{ fontSize: 12, padding: '2px 8px', borderRadius: 6, background: 'var(--bg-input)', color: 'var(--text-secondary)', border: '1px solid rgba(255,255,255,0.06)' }}>
                    {node.network || 'mainnet'}
                  </span>
                </div>

                {/* Block height */}
                <div style={{ marginBottom: 10 }}>
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 3, letterSpacing: '.06em' }}>BLOCK HEIGHT</div>
                  <div style={{ fontSize: 20, fontWeight: 800, letterSpacing: '-0.04em', color: 'var(--accent-blue)', fontFamily: "'JetBrains Mono',monospace" }}>
                    {(node.blockHeight || 0).toLocaleString()}
                  </div>
                </div>

                {/* Sync bar */}
                <div style={{ marginBottom: 12 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
                    <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Sync</span>
                    <span style={{ fontSize: 12, fontWeight: 700, color: node.syncPercent >= 99.9 ? 'var(--success)' : node.syncPercent >= 90 ? 'var(--warning)' : 'var(--critical)' }}>
                      {(node.syncPercent || 0).toFixed(2)}%
                    </span>
                  </div>
                  <div style={{ height: 4, background: 'var(--bg-input)', borderRadius: 3, overflow: 'hidden' }}>
                    <div style={{ height: '100%', width: `${Math.min(node.syncPercent || 0, 100)}%`, background: node.syncPercent >= 99.9 ? 'var(--success)' : node.syncPercent >= 90 ? 'var(--warning)' : 'var(--critical)', borderRadius: 3, transition: 'width 0.5s ease' }} />
                  </div>
                </div>

                {/* Resource bars */}
                <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
                  {[
                    { label: 'CPU', val: node.cpuPercent },
                    { label: 'MEM', val: node.memoryPercent },
                    { label: 'DISK', val: node.diskPercent },
                  ].map(r => (
                    <div key={r.label} style={{ flex: 1 }}>
                      <div style={{ fontSize: 12, color: 'var(--text-secondary)', textAlign: 'center', marginBottom: 3, letterSpacing: '.06em' }}>{r.label}</div>
                      <div style={{ height: 3, background: 'var(--bg-input)', borderRadius: 2 }}>
                        <div style={{ height: '100%', width: `${Math.min(r.val || 0, 100)}%`, background: resourceColor(r.val || 0), borderRadius: 2 }} />
                      </div>
                      <div style={{ fontSize: 12, color: resourceColor(r.val || 0), textAlign: 'center', marginTop: 2, fontWeight: 600 }}>{Math.round(r.val || 0)}%</div>
                    </div>
                  ))}
                </div>

                {/* Footer */}
                <div style={{ display: 'flex', justifyContent: 'space-between', paddingTop: 10, borderTop: '1px solid rgba(255,255,255,0.05)', fontSize: 12, color: 'var(--text-secondary)' }}>
                  <span>{node.peerCount} peers</span>
                  <span>{timeAgo(node.lastSeen || new Date().toISOString())}</span>
                </div>
              </div>
            </Link>
          );
        })}
      </div>

      {filtered.length === 0 && !loading && (
        <div style={{ textAlign: 'center', padding: 60, color: 'var(--text-secondary)', fontSize: 14 }}>
          No nodes match your filters
        </div>
      )}
    </div>
  );
}
