'use client';

import { useState, useEffect } from 'react';
import { ChevronDown, ChevronUp, ExternalLink, AlertCircle, AlertTriangle, Info, CheckCircle, Minimize2, Maximize2 } from 'lucide-react';
import { getAdminToken } from '@/lib/admin-token';
import { ICON_NAV, ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';

interface Incident {
  id: number;
  node_id: string;
  node_name?: string;
  client_type?: string;
  type: string;
  severity: 'critical' | 'warning' | 'info';
  fingerprint: string;
  message: string;
  context: any;
  occurrence_count: number;
  first_seen: string;
  last_seen: string;
  status: string;
  github_issue_url?: string;
  github_issue_number?: number;
  heal_action?: string;
  heal_success?: boolean;
  heal_attempts: number;
  context_history?: any[];
}

interface IncidentsPanelProps {
  refreshInterval?: number;
  defaultCollapsed?: boolean;
}

export default function IncidentsPanel({ refreshInterval = 30000, defaultCollapsed = false }: IncidentsPanelProps) {
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [loading, setLoading] = useState(true);
  const [expandedIncident, setExpandedIncident] = useState<number | null>(null);
  const [filter, setFilter] = useState<'all' | 'critical' | 'warning' | 'info'>('all');
  const [isCollapsed, setIsCollapsed] = useState(defaultCollapsed);
  const [resolvingId, setResolvingId] = useState<number | null>(null);

  // Accepts an AbortSignal so overlapping polls (and filter changes) can't
  // race — stale responses are discarded (#462).
  const fetchIncidents = async (signal?: AbortSignal) => {
    try {
      const params = new URLSearchParams({ status: 'open', limit: '50' });
      if (filter !== 'all') {
        params.set('severity', filter);
      }

      const response = await fetch(`/api/v1/incidents?${params}`, { signal });
      const data = await response.json();

      // A newer fetch (or unmount) superseded this one — drop the result.
      if (signal?.aborted) return;

      if (data.success) {
        setIncidents(data.incidents);
      }
    } catch (error) {
      if (signal?.aborted) return;
      console.error('Failed to fetch incidents:', error);
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    const load = () => fetchIncidents(controller.signal);
    load();
    const interval = setInterval(load, refreshInterval);
    return () => {
      clearInterval(interval);
      controller.abort();
    };
  }, [filter, refreshInterval]);

  const handleResolve = async (incidentId: number) => {
    setResolvingId(incidentId);
    try {
      const response = await fetch(`/api/v1/incidents/${incidentId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${getAdminToken() || ''}`,
        },
        body: JSON.stringify({
          status: 'resolved',
          resolution_notes: 'Manually resolved by user',
        }),
      });

      const data = await response.json();

      if (data.success) {
        // Remove resolved incident from list
        setIncidents(prev => prev.filter(i => i.id !== incidentId));
        if (expandedIncident === incidentId) {
          setExpandedIncident(null);
        }
      } else {
        alert(`Failed to resolve: ${data.error}`);
      }
    } catch (error) {
      console.error('Error resolving incident:', error);
      alert('Failed to resolve incident');
    } finally {
      setResolvingId(null);
    }
  };

  const getSeverityIcon = (severity: string) => {
    switch (severity) {
      case 'critical':
        return <AlertCircle className={`${ICON_CARD} text-red-500`} />;
      case 'warning':
        return <AlertTriangle className={`${ICON_CARD} text-yellow-500`} />;
      default:
        return <Info className={`${ICON_CARD} text-blue-500`} />;
    }
  };

  const getSeverityColor = (severity: string) => {
    switch (severity) {
      case 'critical':
        return 'border-red-500 bg-red-500/10';
      case 'warning':
        return 'border-yellow-500 bg-yellow-500/10';
      default:
        return 'border-blue-500 bg-blue-500/10';
    }
  };

  const getHealStatusIcon = (healAction?: string, healSuccess?: boolean) => {
    if (!healAction || healAction === 'none') {
      return <span className="text-[var(--text-secondary)] text-sm">—</span>;
    }
    
    if (healSuccess) {
      return <span className="text-green-400 text-base">✅</span>;
    } else {
      return <span className="text-red-400 text-base">❌</span>;
    }
  };

  const formatTimestamp = (timestamp: string) => {
    const date = new Date(timestamp);
    const now = new Date();
    const diffMs = now.getTime() - date.getTime();
    const diffMins = Math.floor(diffMs / 60000);
    
    if (diffMins < 1) return 'Just now';
    if (diffMins < 60) return `${diffMins}m ago`;
    if (diffMins < 1440) return `${Math.floor(diffMins / 60)}h ago`;
    return date.toLocaleDateString();
  };

  const toggleExpand = (incidentId: number) => {
    setExpandedIncident(expandedIncident === incidentId ? null : incidentId);
  };

  if (loading) {
    return (
      <div className="bg-[var(--bg-card)] rounded-xl p-6 border border-[var(--border-card)]">
        <div className="flex items-center justify-center h-40">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-[var(--accent-blue)]"></div>
        </div>
      </div>
    );
  }

  return (
    <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-card)] overflow-hidden">
      {/* Header with Collapse Toggle */}
      <div 
        className="flex items-center justify-between p-4 cursor-pointer hover:bg-[var(--bg-hover)] transition-colors border-b border-[var(--border-card)]"
        onClick={() => setIsCollapsed(!isCollapsed)}
      >
        <h2 className="text-base font-medium text-[var(--text-primary)] flex items-center gap-2">
          <AlertCircle className={`${ICON_CARD} text-[var(--accent-blue)]`} />
          Active Incidents
          {incidents.length > 0 && (
            <span className="px-2 py-0.5 bg-red-500 text-[var(--text-primary)] text-sm rounded-full">
              {incidents.length}
            </span>
          )}
        </h2>
        
        <div className="flex items-center gap-3">
          {/* Filter (only show when expanded) */}
          {!isCollapsed && (
            <div className="flex gap-2" onClick={(e) => e.stopPropagation()}>
              {['all', 'critical', 'warning', 'info'].map((f) => (
                <button
                  key={f}
                  onClick={() => setFilter(f as any)}
                  className={`px-3 py-1 rounded-xl text-sm font-medium transition-colors ${
                    filter === f
                      ? 'bg-[var(--accent-blue)] text-[var(--text-primary)]'
                      : 'bg-[var(--bg-card-hover)] text-[var(--text-secondary)] hover:bg-[var(--bg-card-hover)]'
                  }`}
                >
                  {f.charAt(0).toUpperCase() + f.slice(1)}
                </button>
              ))}
            </div>
          )}
          
          {/* Collapse Toggle Icon */}
          <button 
            className="p-2 hover:bg-[var(--bg-card-hover)] rounded-xl transition-colors"
            onClick={(e) => {
              e.stopPropagation();
              setIsCollapsed(!isCollapsed);
            }}
          >
            {isCollapsed ? (
              <Maximize2 className={`${ICON_NAV} text-[var(--text-secondary)]`} />
            ) : (
              <Minimize2 className={`${ICON_NAV} text-[var(--text-secondary)]`} />
            )}
          </button>
        </div>
      </div>

      {/* Content (collapsible) */}
      {!isCollapsed && (
        <div className="p-4">
          {/* Incidents List */}
          {incidents.length === 0 ? (
            <div className="text-center py-8 text-[var(--text-secondary)]">
              <Info className={`${ICON_EMPTY} mx-auto mb-3 opacity-50`} />
              <p>No active incidents</p>
            </div>
          ) : (
            <div className="space-y-3">
              {incidents.map((incident) => (
                <div
                  key={incident.id}
                  className={`border rounded-xl overflow-hidden ${getSeverityColor(incident.severity)}`}
                >
                  {/* Incident Header */}
                  <div
                    className="p-4 cursor-pointer hover:bg-[var(--bg-hover)] transition-colors"
                    onClick={() => toggleExpand(incident.id)}
                  >
                    <div className="flex items-start gap-3">
                      {/* Severity Icon */}
                      {getSeverityIcon(incident.severity)}
                      
                      {/* Main Info */}
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 mb-1">
                          <h3 className="font-medium text-[var(--text-primary)] truncate">
                            {incident.type.replace(/_/g, ' ')}
                          </h3>
                          
                          {/* Occurrence Badge */}
                          <span className="px-2 py-0.5 bg-[var(--bg-card-hover)] text-[var(--text-primary)] text-xs rounded-full">
                            {incident.occurrence_count}x
                          </span>
                          
                          {/* Heal Status */}
                          {getHealStatusIcon(incident.heal_action, incident.heal_success)}
                          
                          {/* GitHub Link */}
                          {incident.github_issue_url && (
                            <a
                              href={incident.github_issue_url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="text-[var(--accent-blue)] hover:text-blue-400 transition-colors"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <ExternalLink className={ICON_NAV} />
                            </a>
                          )}
                        </div>
                        
                        <p className="text-sm text-[var(--text-secondary)] truncate mb-2">
                          {incident.message}
                        </p>
                        
                        <div className="flex items-center gap-4 text-xs text-[var(--text-secondary)]">
                          <span>{incident.node_name || 'Unknown Node'}</span>
                          <span>•</span>
                          <span>{incident.client_type || 'unknown'}</span>
                          <span>•</span>
                          <span>Last seen: {formatTimestamp(incident.last_seen)}</span>
                          {incident.heal_attempts > 0 && (
                            <>
                              <span>•</span>
                              <span>Heal attempts: {incident.heal_attempts}</span>
                            </>
                          )}
                        </div>
                      </div>
                      
                      {/* Expand Icon */}
                      <div className="flex-shrink-0">
                        {expandedIncident === incident.id ? (
                          <ChevronUp className={`${ICON_NAV} text-[var(--text-secondary)]`} />
                        ) : (
                          <ChevronDown className={`${ICON_NAV} text-[var(--text-secondary)]`} />
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Expanded Details */}
                  {expandedIncident === incident.id && (
                    <div className="px-4 pb-4 space-y-4 border-t border-[var(--border-card)]/50">
                      {/* Context */}
                      <div className="mt-4">
                        <h4 className="text-sm font-medium text-[var(--text-secondary)] mb-2">Context</h4>
                        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
                          <div>
                            <span className="text-[var(--text-secondary)]">Block:</span>
                            <span className="ml-2 text-[var(--text-primary)]">{incident.context?.block || '—'}</span>
                          </div>
                          <div>
                            <span className="text-[var(--text-secondary)]">Peers:</span>
                            <span className="ml-2 text-[var(--text-primary)]">{incident.context?.peers || '—'}</span>
                          </div>
                          <div>
                            <span className="text-[var(--text-secondary)]">CPU:</span>
                            <span className="ml-2 text-[var(--text-primary)]">{incident.context?.cpu_percent || '—'}%</span>
                          </div>
                          <div>
                            <span className="text-[var(--text-secondary)]">Disk:</span>
                            <span className="ml-2 text-[var(--text-primary)]">{incident.context?.disk_percent || '—'}%</span>
                          </div>
                        </div>
                      </div>

                      {/* Recent Logs */}
                      {incident.context?.last_logs && incident.context.last_logs.length > 0 && (
                        <div>
                          <h4 className="text-sm font-medium text-[var(--text-secondary)] mb-2">Recent Logs</h4>
                          <div className="bg-black/30 rounded-xl p-3 max-h-48 overflow-y-auto">
                            <pre className="text-xs text-[var(--text-secondary)] font-mono whitespace-pre-wrap">
                              {incident.context.last_logs.slice(-10).join('\n')}
                            </pre>
                          </div>
                        </div>
                      )}

                      {/* Timeline */}
                      <div>
                        <h4 className="text-sm font-medium text-[var(--text-secondary)] mb-2">Timeline</h4>
                        <div className="space-y-2 text-xs text-[var(--text-secondary)]">
                          <div>First seen: {new Date(incident.first_seen).toLocaleString()}</div>
                          <div>Last seen: {new Date(incident.last_seen).toLocaleString()}</div>
                          <div>Fingerprint: <code className="text-[var(--text-secondary)]">{incident.fingerprint.substring(0, 16)}...</code></div>
                        </div>
                      </div>

                      {/* Action Buttons */}
                      <div className="flex gap-3 pt-2">
                        <button
                          onClick={() => handleResolve(incident.id)}
                          disabled={resolvingId === incident.id}
                          className="flex items-center gap-2 px-4 py-2 bg-green-600 hover:bg-green-700 text-[var(--text-primary)] rounded-xl font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          {resolvingId === incident.id ? (
                            <>
                              <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                              Resolving...
                            </>
                          ) : (
                            <>
                              <CheckCircle className={ICON_NAV} />
                              Mark as Solved
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
