'use client';

import { useState, useCallback, useMemo } from 'react';
import Link from 'next/link';
import { ErrorState } from '@/components/ui';
import { useVisibilityPolling } from '@/lib/hooks/useVisibilityPolling';
import { Toast, useToast } from '@/components/ui/Toast';
import { statusColor, resourceColor, timeAgo, fetchErrorMessage } from '@/lib/v2-helpers';

interface FleetNode {
  id: string;
  name: string;
  host: string;
  clientType: string;
  status: string;
  blockHeight: number;
  syncPercent: number;
  peerCount: number;
  cpuPercent: number;
  memoryPercent: number;
  diskPercent: number;
  lastSeen: string;
  network: string;
}

export default function V2FleetPage() {
  const [nodes, setNodes] = useState<FleetNode[]>([]);
  const [alerts, setAlerts] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [expandedHosts, setExpandedHosts] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const { toast, showToast, clearToast } = useToast();

  const fetchData = useCallback(async () => {
    try {
      setError(null);
      const [fleetRes, alertsRes] = await Promise.all([
        fetch('/api/v1/fleet/overview', { cache: 'no-store' }),
        fetch('/api/v1/alerts', { cache: 'no-store' }),
      ]);
      if (!fleetRes.ok) throw new Error(`Fleet request failed (${fleetRes.status})`);
      const d = await fleetRes.json();
      const n = d.data?.nodes || [];
      setNodes(n);
      // Auto-expand all hosts
      const hosts = new Set<string>(n.map((node: FleetNode) => node.host || 'unknown'));
      setExpandedHosts(hosts);
      // Alerts are secondary: a failure here must not blank the fleet view.
      if (alertsRes.ok) {
        const a = await alertsRes.json();
        setAlerts(a.alerts || []);
      }
    } catch (e) {
      setError(fetchErrorMessage(e, 'Failed to load fleet data'));
    } finally {
      setLoading(false);
    }
  }, []);

  useVisibilityPolling(fetchData, 15000);

  // Group nodes by host
  const grouped = useMemo(() => {
    const map: Record<string, FleetNode[]> = {};
    nodes.forEach(n => {
      const h = n.host || 'unknown';
      if (!map[h]) map[h] = [];
      map[h].push(n);
    });
    return map;
  }, [nodes]);

  const stats = useMemo(() => ({
    total: nodes.length,
    healthy: nodes.filter(n => n.status === 'healthy').length,
    syncing: nodes.filter(n => n.status === 'syncing').length,
    offline: nodes.filter(n => n.status === 'offline').length,
    hosts: Object.keys(grouped).length,
  }), [nodes, grouped]);

  const activeAlerts = alerts.filter(a => a.status === 'active' || a.status === 'firing');
  const criticalAlerts = activeAlerts.filter(a => a.severity === 'critical');

  const toggleSelect = (id: string) => {
    const s = new Set(selected);
    if (s.has(id)) s.delete(id); else s.add(id);
    setSelected(s);
  };

  const toggleHost = (host: string) => {
    const s = new Set(expandedHosts);
    if (s.has(host)) s.delete(host); else s.add(host);
    setExpandedHosts(s);
  };

  const selectAll = () => setSelected(new Set(nodes.map(n => n.id)));
  const clearSelection = () => setSelected(new Set());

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
          title="Unable to load fleet"
          message={error}
          onRetry={fetchData}
        />
      </div>
    );
  }

  return (
    <div>
      {/* Stale-data error banner: last good snapshot stays visible, retry offered */}
      {error && (
        <div role="alert" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, padding: '10px 14px', marginBottom: 14, borderRadius: 10, background: 'rgba(255,69,58,0.08)', border: '1px solid rgba(255,69,58,0.25)', flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12, color: 'var(--critical)' }}>Unable to refresh fleet: {error}. Showing last known data.</span>
          <button onClick={fetchData}
            style={{ padding: '5px 12px', borderRadius: 8, background: 'rgba(255,69,58,0.1)', border: '1px solid rgba(255,69,58,0.3)', color: 'var(--critical)', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>
            ↺ Retry
          </button>
        </div>
      )}
      {/* Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 24, flexWrap: 'wrap', gap: 12, opacity: 1 }}>
        <div>
          <h1 style={{ fontSize: 24, fontWeight: 800, letterSpacing: '-0.04em', background: 'linear-gradient(135deg,white 60%,rgba(0,212,255,0.6))', WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent', margin: 0 }}>Fleet Management</h1>
          <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>{stats.hosts} servers · {stats.total} nodes · auto-refresh 15s</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          {selected.size > 0 && (
            <>
              <span style={{ padding: '8px 12px', borderRadius: 10, background: 'rgba(0,212,255,0.08)', border: '1px solid rgba(0,212,255,0.2)', color: 'var(--accent-blue)', fontSize: 12, fontWeight: 600 }}>
                {selected.size} selected
              </span>
              <button onClick={clearSelection} style={{ padding: '8px 14px', borderRadius: 10, background: 'var(--bg-input)', border: '1px solid rgba(255,255,255,0.1)', color: 'var(--text-secondary)', fontSize: 12, cursor: 'pointer' }}>
                Clear
              </button>
            </>
          )}
          <button onClick={fetchData} style={{ padding: '8px 16px', borderRadius: 10, background: 'rgba(0,212,255,0.08)', border: '1px solid rgba(0,212,255,0.2)', color: 'var(--accent-blue)', fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>
            ↺ Refresh
          </button>
        </div>
      </div>

      {/* Stats */}
      <div className="v2-grid-4" style={{ marginBottom: 20 }}>
        {[
          { label: 'SERVERS', value: stats.hosts, color: '#BF5AF2', sub: 'unique hosts' },
          { label: 'HEALTHY', value: stats.healthy, color: 'var(--success)', sub: `${stats.total ? ((stats.healthy / stats.total) * 100).toFixed(0) : 0}% of fleet` },
          { label: 'SYNCING', value: stats.syncing, color: 'var(--accent-blue)', sub: 'catching up' },
          { label: 'ALERTS', value: activeAlerts.length, color: criticalAlerts.length > 0 ? 'var(--critical)' : 'var(--warning)', sub: `${criticalAlerts.length} critical` },
        ].map((c, i) => (
          <div key={c.label} className="glass-card" style={{ padding: 20, animationDelay: `${i * 0.05}s` }}>
            <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', letterSpacing: '.1em', marginBottom: 8 }}>{c.label}</div>
            <div style={{ fontSize: 28, fontWeight: 800, letterSpacing: '-0.04em', color: c.color }}>{c.value}</div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>{c.sub}</div>
          </div>
        ))}
      </div>

      {/* Bulk Actions */}
      {selected.size > 0 && (
        <div className="glass-card" style={{ padding: '12px 16px', marginBottom: 16, animationDelay: '0.2s' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Bulk actions for {selected.size} selected:</span>
            {[
              { label: '⟳ Restart Selected', color: '#0A84FF' },
              { label: '↑ Update Selected', color: 'var(--success)' },
              { label: '⊘ Force Sync', color: 'var(--warning)' },
            ].map(a => (
              <button key={a.label} onClick={() => showToast('Action: ' + a.label + ' — implement via API', 'info')}
                style={{ padding: '6px 14px', borderRadius: 8, background: `${a.color}15`, border: `1px solid ${a.color}30`, color: a.color, fontSize: 12, fontWeight: 600, cursor: 'pointer' }}>
                {a.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Grouped by Host */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginBottom: 24 }}>
        {Object.entries(grouped).map(([host, hostNodes], gi) => {
          const isExpanded = expandedHosts.has(host);
          const hostHealthy = hostNodes.filter(n => n.status === 'healthy').length;
          const hostOffline = hostNodes.filter(n => n.status === 'offline').length;
          const allSelected = hostNodes.every(n => selected.has(n.id));
          return (
            <div key={host} className="glass-card" style={{ padding: 0, overflow: 'hidden', animationDelay: `${0.2 + gi * 0.04}s` }}>
              {/* Host header */}
              <div
                onClick={() => toggleHost(host)}
                style={{ padding: '14px 20px', display: 'flex', alignItems: 'center', gap: 12, cursor: 'pointer', borderBottom: isExpanded ? '1px solid rgba(255,255,255,0.06)' : 'none', background: 'var(--bg-input)' }}
              >
                <div
                  onClick={e => { e.stopPropagation(); if (allSelected) hostNodes.forEach(n => { const s = new Set(selected); s.delete(n.id); setSelected(s); }); else { const s = new Set(selected); hostNodes.forEach(n => s.add(n.id)); setSelected(s); }}}
                  style={{ width: 16, height: 16, borderRadius: 4, border: `1px solid ${allSelected ? 'var(--accent-blue)' : 'rgba(255,255,255,0.2)'}`, background: allSelected ? 'rgba(0,212,255,0.2)' : 'transparent', cursor: 'pointer', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, color: 'var(--accent-blue)' }}
                >
                  {allSelected ? '✓' : ''}
                </div>
                <div style={{ fontSize: 16 }}>🖥️</div>
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: 14, fontWeight: 700, color: 'var(--text-primary)', fontFamily: "'JetBrains Mono',monospace" }}>{host}</div>
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
                    {hostNodes.length} nodes · {hostHealthy} healthy{hostOffline > 0 ? ` · ${hostOffline} offline` : ''}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  {hostNodes.map(n => (
                    <div key={n.id} style={{ width: 8, height: 8, borderRadius: '50%', background: statusColor(n.status) }} title={n.name} />
                  ))}
                </div>
                <span style={{ fontSize: 16, color: 'var(--text-secondary)', transition: 'transform 0.2s', transform: isExpanded ? 'rotate(90deg)' : 'none' }}>›</span>
              </div>

              {/* Nodes in this host */}
              {isExpanded && (
                <div style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {hostNodes.map(node => {
                    const sc = statusColor(node.status);
                    const isSel = selected.has(node.id);
                    return (
                      <div key={node.id}
                        style={{ padding: '12px 14px', borderRadius: 12, background: isSel ? 'rgba(0,212,255,0.04)' : 'rgba(255,255,255,0.02)', border: `1px solid ${isSel ? 'rgba(0,212,255,0.2)' : 'rgba(255,255,255,0.05)'}`, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                        <div
                          onClick={() => toggleSelect(node.id)}
                          style={{ width: 16, height: 16, borderRadius: 4, border: `1px solid ${isSel ? 'var(--accent-blue)' : 'rgba(255,255,255,0.15)'}`, background: isSel ? 'rgba(0,212,255,0.2)' : 'transparent', cursor: 'pointer', flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, color: 'var(--accent-blue)' }}
                        >
                          {isSel ? '✓' : ''}
                        </div>
                        <div style={{ flex: '1 1 180px', minWidth: 0 }}>
                          <Link href={`/v2/nodes/${node.id}`} style={{ textDecoration: 'none' }}>
                            <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-primary)' }}>{node.name}</div>
                          </Link>
                          <div style={{ fontSize: 12, color: 'var(--text-secondary)', fontFamily: "'JetBrains Mono',monospace", marginTop: 2 }}>{node.clientType}</div>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                          <div style={{ width: 7, height: 7, borderRadius: '50%', background: sc }} />
                          <span style={{ fontSize: 12, color: sc, fontWeight: 700, textTransform: 'uppercase' }}>{node.status}</span>
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--accent-blue)', fontFamily: "'JetBrains Mono',monospace", fontWeight: 700 }}>
                          #{(node.blockHeight || 0).toLocaleString()}
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                          {(node.syncPercent || 0).toFixed(1)}% sync
                        </div>
                        <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
                          {[
                            { l: 'CPU', v: node.cpuPercent },
                            { l: 'MEM', v: node.memoryPercent },
                            { l: 'DSK', v: node.diskPercent },
                          ].map(r => (
                            <div key={r.l} style={{ textAlign: 'center' }}>
                              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 2 }}>{r.l}</div>
                              <div style={{ fontSize: 12, fontWeight: 700, color: resourceColor(r.v || 0) }}>{Math.round(r.v || 0)}%</div>
                            </div>
                          ))}
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginLeft: 'auto' }}>
                          {timeAgo(node.lastSeen || new Date().toISOString())}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* Incident Panel */}
      {activeAlerts.length > 0 && (
        <div className="glass-card" style={{ padding: 20, animationDelay: '0.4s' }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 16, letterSpacing: '.06em' }}>ACTIVE INCIDENTS ({activeAlerts.length})</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {activeAlerts.slice(0, 10).map((a, i) => {
              const sc = a.severity === 'critical' ? 'var(--critical)' : a.severity === 'warning' ? 'var(--warning)' : '#0A84FF';
              return (
                <div key={i} style={{ padding: '10px 14px', borderRadius: 10, background: `color-mix(in srgb, ${sc} 3%, transparent)`, border: `1px solid color-mix(in srgb, ${sc} 13%, transparent)`, display: 'flex', alignItems: 'center', gap: 12 }}>
                  <div style={{ width: 8, height: 8, borderRadius: '50%', background: sc, flexShrink: 0 }} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)', fontWeight: 600 }}>{a.title}</div>
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>{a.node_name}</div>
                  </div>
                  <span style={{ fontSize: 12, fontWeight: 700, padding: '2px 8px', borderRadius: 5, background: `color-mix(in srgb, ${sc} 8%, transparent)`, color: sc, textTransform: 'uppercase', flexShrink: 0 }}>{a.severity}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}
      {toast && <Toast message={toast.message} type={toast.type} onClose={clearToast} />}
    </div>
  );
}
