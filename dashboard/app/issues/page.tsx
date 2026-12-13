'use client';

import { useState, useEffect, useCallback, useMemo } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import { EmptyState } from '@/components/ui';
import { formatTimeAgo } from '@/lib/formatters';
import { 
  AlertCircle, 
  AlertTriangle, 
  Info, 
  CheckCircle2, 
  ExternalLink,
  ChevronDown,
  ChevronRight,
  RefreshCw,
  Filter,
  X,
  Clock,
  Server,
  Cpu,
  HardDrive,
  MemoryStick,
  Wifi,
  FileCode,
  Github,
  GitPullRequest,
  Check,
  TrendingUp,
  TrendingDown,
  Activity,
  Calendar,
  EyeOff,
  User,
  ArrowUpDown,
  MessageSquare,
  Loader2
} from 'lucide-react';
import { ICON_EMPTY } from '@/lib/design-tokens';

type IssueSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';
type IssueStatus = 'open' | 'investigating' | 'resolved' | 'ignored';
type IssueType = 'sync_stall' | 'peer_drop' | 'disk_critical' | 'rpc_error' | 'bad_block' | 'container_crash' | 'other';
type IssueSortBy = 'severity' | 'node' | 'status' | 'first_seen' | 'last_seen';
type IssueSortOrder = 'asc' | 'desc';

const sortByLabels: Record<IssueSortBy, string> = {
  last_seen: 'Last Seen',
  first_seen: 'First Seen',
  severity: 'Severity',
  node: 'Node',
  status: 'Status',
};

interface Issue {
  id: string;
  node_id: string;
  node_name: string;
  type: IssueType;
  severity: IssueSeverity;
  title: string;
  description: string | null;
  diagnostics: {
    blockHeight?: number;
    peerCount?: number;
    cpuPercent?: number;
    memoryPercent?: number;
    diskPercent?: number;
    clientVersion?: string;
    clientType?: string;
    rpcLatencyMs?: number;
    isSyncing?: boolean;
    syncPercent?: number;
    recentErrors?: string[];
    logs?: string;
  };
  status: IssueStatus;
  resolved_by: string | null;
  resolution_note: string | null;
  github_issue_url: string | null;
  github_pr_url: string | null;
  solution_code: string | null;
  solution_description: string | null;
  duplicate_of: string | null;
  occurrence_count: number;
  first_seen: string;
  last_seen: string;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
  node_ip: string | null;
  client_type: string | null;
  client_version: string | null;
  node_role: string | null;
}

interface Summary {
  open: number;
  critical: number;
  high: number;
  resolved: number;
  ignored: number;
  total: number;
}

interface ResolutionStats {
  avgResolutionTime: string;
  openCount: number;
  resolvedCount: number;
  ignoredCount: number;
  bySeverity: Record<IssueSeverity, { open: number; resolved: number }>;
}

interface TrendData {
  date: string;
  opened: number;
  resolved: number;
}

const severityConfig: Record<IssueSeverity, { icon: React.ReactNode; color: string; bg: string; border: string }> = {
  critical: {
    icon: <AlertCircle className="w-4 h-4" />,
    color: 'text-[var(--critical)]',
    bg: 'bg-[var(--critical)]/10',
    border: 'border-[var(--critical)]/20',
  },
  high: {
    icon: <AlertTriangle className="w-4 h-4" />,
    color: 'text-[var(--warning)]',
    bg: 'bg-[var(--warning)]/10',
    border: 'border-[var(--warning)]/20',
  },
  medium: {
    icon: <AlertTriangle className="w-4 h-4" />,
    color: 'text-[var(--warning)]',
    bg: 'bg-[var(--warning)]/10',
    border: 'border-[var(--warning)]/20',
  },
  low: {
    icon: <Info className="w-4 h-4" />,
    color: 'text-[var(--accent-blue)]',
    bg: 'bg-[var(--accent-blue)]/10',
    border: 'border-[var(--accent-blue)]/20',
  },
  info: {
    icon: <Info className="w-4 h-4" />,
    color: 'text-[var(--text-muted)]',
    bg: 'bg-[var(--text-muted)]/10',
    border: 'border-[var(--text-muted)]/20',
  },
};

const typeLabels: Record<IssueType, string> = {
  sync_stall: 'Sync Stall',
  peer_drop: 'Peer Drop',
  disk_critical: 'Disk Critical',
  rpc_error: 'RPC Error',
  bad_block: 'Bad Block',
  container_crash: 'Container Crash',
  other: 'Other',
};

function SeverityBadge({ severity }: { severity: IssueSeverity }) {
  const config = severityConfig[severity];
  return (
    <span className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-xl text-xs font-medium ${config.color} ${config.bg} border ${config.border}`}>
      {config.icon}
      {severity?.toUpperCase()}
    </span>
  );
}

function StatusBadge({ status }: { status: IssueStatus }) {
  switch (status) {
    case 'open':
      return (
        <span className="inline-flex items-center gap-1.5 px-2 py-1 rounded-xl text-xs font-medium text-[var(--critical)] bg-[var(--critical)]/10 border border-[var(--critical)]/20">
          <span className="w-1.5 h-1.5 rounded-full bg-[var(--critical)] animate-pulse" />
          Open
        </span>
      );
    case 'investigating':
      return (
        <span className="inline-flex items-center gap-1.5 px-2 py-1 rounded-xl text-xs font-medium text-[var(--warning)] bg-[var(--warning)]/10 border border-[var(--warning)]/20">
          <Activity className="w-3.5 h-3.5" />
          Investigating
        </span>
      );
    case 'resolved':
      return (
        <span className="inline-flex items-center gap-1.5 px-2 py-1 rounded-xl text-xs font-medium text-[var(--success)] bg-[var(--success)]/10 border border-[var(--success)]/20">
          <CheckCircle2 className="w-3.5 h-3.5" />
          Resolved
        </span>
      );
    case 'ignored':
      return (
        <span className="inline-flex items-center gap-1.5 px-2 py-1 rounded-xl text-xs font-medium text-[var(--text-muted)] bg-[var(--text-muted)]/10 border border-[var(--text-muted)]/20">
          <EyeOff className="w-3.5 h-3.5" />
          Ignored
        </span>
      );
  }
}

function formatDuration(from: string, to?: string): string {
  const start = new Date(from).getTime();
  const end = to ? new Date(to).getTime() : Date.now();
  const diff = end - start;
  
  const hours = Math.floor(diff / 3600000);
  const minutes = Math.floor((diff % 3600000) / 60000);
  
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}m`;
}

// Issue Timeline Component
function IssueTimeline({ issue }: { issue: Issue }) {
  const events = [
    { label: 'Created', time: issue.created_at, icon: <Clock className="w-4 h-4" />, color: 'text-[var(--text-muted)]' },
    { label: 'First Seen', time: issue.first_seen, icon: <AlertCircle className="w-4 h-4" />, color: 'text-[var(--warning)]' },
    ...(issue.last_seen !== issue.first_seen ? [{ label: 'Last Seen', time: issue.last_seen, icon: <Activity className="w-4 h-4" />, color: 'text-[var(--accent-blue)]' }] : []),
    ...(issue.resolved_at ? [{ label: 'Resolved', time: issue.resolved_at, icon: <CheckCircle2 className="w-4 h-4" />, color: 'text-[var(--success)]' }] : []),
  ];

  return (
    <div>
      <div className="flex items-center gap-2 mt-3 overflow-x-auto">
        {events.map((event, i) => (
          <>
            <div key={event.label} className="flex items-center gap-2 flex-shrink-0">
              <div className={`p-1.5 rounded-xl ${event.color} bg-[var(--bg-hover)]`}>
                {event.icon}
              </div>
              <div className="text-xs">
                <div className="text-[var(--text-tertiary)]">{event.label}</div>
                <div className={event.color}>{formatTimeAgo(event.time)}</div>
              </div>
            </div>
            {i < events.length - 1 && (
              <div className="w-6 h-px bg-[var(--bg-input)] flex-shrink-0" />
            )}
          </>
        ))}
      </div>
      {issue.resolution_note && (
        <div className="flex items-start gap-1.5 mt-2 text-xs text-[var(--text-tertiary)]">
          <MessageSquare className="w-3.5 h-3.5 mt-0.5 flex-shrink-0 text-[var(--success)]" />
          <span>
            <span className="text-[var(--text-muted)]">Reason: </span>
            {issue.resolution_note}
          </span>
        </div>
      )}
    </div>
  );
}

// Trends Chart Component
function TrendsChart({ data }: { data: TrendData[] }) {
  if (data.length === 0) return null;

  const maxValue = Math.max(...data.map(d => Math.max(d.opened, d.resolved)), 1);
  const width = 600;
  const height = 200;
  const padding = { top: 20, right: 30, bottom: 40, left: 40 };
  const chartWidth = width - padding.left - padding.right;
  const chartHeight = height - padding.top - padding.bottom;

  const getX = (i: number) => padding.left + (i / (data.length - 1 || 1)) * chartWidth;
  const getY = (val: number) => padding.top + chartHeight - (val / maxValue) * chartHeight;

  const openedPoints = data.map((d, i) => `${i === 0 ? 'M' : 'L'} ${getX(i)} ${getY(d.opened)}`).join(' ');
  const resolvedPoints = data.map((d, i) => `${i === 0 ? 'M' : 'L'} ${getX(i)} ${getY(d.resolved)}`).join(' ');

  return (
    <div className="w-full overflow-x-auto">
      <svg viewBox={`0 0 ${width} ${height}`} className="w-full min-w-[400px]">
        {/* Grid lines */}
        {[0, 0.25, 0.5, 0.75, 1].map(t => (
          <line
            key={t}
            x1={padding.left}
            y1={padding.top + t * chartHeight}
            x2={width - padding.right}
            y2={padding.top + t * chartHeight}
            stroke="var(--bg-hover)"
            strokeWidth="1"
          />
        ))}

        {/* Opened line */}
        <path d={openedPoints} fill="none" stroke="var(--critical)" strokeWidth="2" strokeLinecap="round" />
        
        {/* Resolved line */}
        <path d={resolvedPoints} fill="none" stroke="var(--success)" strokeWidth="2" strokeLinecap="round" strokeDasharray="4,4" />

        {/* Data points */}
        {data.map((d, i) => (
          <>
            <circle key={`opened-${i}`} cx={getX(i)} cy={getY(d.opened)} r="4" fill="var(--critical)" />
            <circle key={`resolved-${i}`} cx={getX(i)} cy={getY(d.resolved)} r="4" fill="var(--success)" />
          </>
        ))}

        {/* X-axis labels */}
        {data.map((d, i) => (
          <text
            key={i}
            x={getX(i)}
            y={height - 10}
            textAnchor="middle"
            fill="var(--text-muted)"
            fontSize="10"
          >
            {new Date(d.date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
          </text>
        ))}

        {/* Y-axis label */}
        <text x="20" y={height / 2} textAnchor="middle" fill="var(--text-muted)" fontSize="10" transform={`rotate(-90, 20, ${height / 2})`}>
          Issues
        </text>
      </svg>

      {/* Legend */}
      <div className="flex items-center justify-center gap-6 mt-2">
        <div className="flex items-center gap-2">
          <div className="w-4 h-0.5 bg-[var(--critical)] rounded-xl" />
          <span className="text-xs text-[var(--text-tertiary)]">Opened</span>
        </div>
        <div className="flex items-center gap-2">
          <div className="w-4 h-0.5 bg-[var(--success)] rounded-xl border-dashed" style={{ borderTop: '2px dashed var(--success)' }} />
          <span className="text-xs text-[var(--text-tertiary)]">Resolved</span>
        </div>
      </div>
    </div>
  );
}

// Resolution Stats Cards
function ResolutionStats({ stats }: { stats: ResolutionStats }) {
  return (
    <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
      <div className="bg-[var(--bg-card)]/50 border border-[var(--border-input)] rounded-xl p-4">
        <div className="flex items-center gap-2 mb-2">
          <Clock className="w-4 h-4 text-[var(--accent-blue)]" />
          <span className="text-xs text-[var(--text-muted)]">Avg Resolution</span>
        </div>
        <div className="text-2xl font-medium text-[var(--text-primary)]">{stats.avgResolutionTime}</div>
      </div>

      <div className="bg-[var(--bg-card)]/50 border border-[var(--border-input)] rounded-xl p-4">
        <div className="flex items-center gap-2 mb-2">
          <AlertCircle className="w-4 h-4 text-[var(--critical)]" />
          <span className="text-xs text-[var(--text-muted)]">Open</span>
        </div>
        <div className="text-2xl font-medium text-[var(--critical)]">{stats.openCount}</div>
      </div>

      <div className="bg-[var(--bg-card)]/50 border border-[var(--border-input)] rounded-xl p-4">
        <div className="flex items-center gap-2 mb-2">
          <CheckCircle2 className="w-4 h-4 text-[var(--success)]" />
          <span className="text-xs text-[var(--text-muted)]">Resolved</span>
        </div>
        <div className="text-2xl font-medium text-[var(--success)]">{stats.resolvedCount}</div>
      </div>

      <div className="bg-[var(--bg-card)]/50 border border-[var(--border-input)] rounded-xl p-4">
        <div className="flex items-center gap-2 mb-2">
          <Activity className="w-4 h-4 text-[var(--warning)]" />
          <span className="text-xs text-[var(--text-muted)]">Resolution Rate</span>
        </div>
        <div className="text-2xl font-medium text-[var(--warning)]">
          {stats.resolvedCount + stats.openCount > 0 
            ? Math.round((stats.resolvedCount / (stats.resolvedCount + stats.openCount)) * 100) 
            : 0}%
        </div>
      </div>
    </div>
  );
}

// Severity Breakdown
function SeverityBreakdown({ bySeverity }: { bySeverity: ResolutionStats['bySeverity'] }) {
  const severities: IssueSeverity[] = ['critical', 'high', 'medium', 'low', 'info'];
  
  return (
    <div className="bg-[var(--bg-card)]/50 border border-[var(--border-input)] rounded-xl p-4">
      <div className="flex items-center gap-2 mb-4">
        <TrendingUp className="w-4 h-4 text-[var(--text-muted)]" />
        <span className="text-sm font-medium text-[var(--text-primary)]">By Severity</span>
      </div>
      
      <div className="space-y-3">
        {severities.map(sev => {
          const data = bySeverity[sev] || { open: 0, resolved: 0 };
          const total = data.open + data.resolved;
          if (total === 0) return null;
          
          return (
            <div key={sev} className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <div className={`w-2 h-2 rounded-full ${severityConfig[sev].color.replace('text-', 'bg-')}`} />
                <span className="text-sm text-[var(--text-primary)] capitalize">{sev}</span>
              </div>
              <div className="flex items-center gap-3">
                <span className="text-xs text-[var(--critical)]">{data.open} open</span>
                <span className="text-xs text-[var(--success)]">{data.resolved} resolved</span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function IssueCard({
  issue,
  selected,
  onSelect,
  onResolve,
  isResolving,
  onCreateGithubIssue,
  isCreatingGithubIssue
}: {
  issue: Issue;
  selected: boolean;
  onSelect: (id: string, checked: boolean) => void;
  onResolve: (id: string) => void;
  isResolving: boolean;
  onCreateGithubIssue: (id: string) => void;
  isCreatingGithubIssue: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [showSolution, setShowSolution] = useState(false);

  const diagnostics = issue.diagnostics || {};
  const hasSolution = issue.solution_description || issue.solution_code;

  return (
    <div className="bg-[var(--bg-card)]/50 border border-[var(--border-input)] rounded-xl overflow-hidden">
      <div
        role="button"
        tabIndex={0}
        className="p-3 sm:p-4 cursor-pointer hover:bg-[var(--bg-hover)] transition-colors"
        onClick={() => setExpanded(!expanded)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            setExpanded(!expanded);
          }
        }}
      >
        <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
          <div className="flex items-start gap-2 sm:gap-3 flex-1 min-w-0">
            <input
              type="checkbox"
              checked={selected}
              onChange={(e) => onSelect(issue.id, e.target.checked)}
              onClick={(e) => e.stopPropagation()}
              className="mt-1.5 w-4 h-4 rounded-xl border-[var(--border-input)] bg-[var(--bg-hover)] text-[var(--accent-blue)] focus:ring-[var(--accent-blue)] focus:ring-offset-0 cursor-pointer flex-shrink-0"
              aria-label={`Select issue ${issue.title}`}
            />
            <div className="mt-0.5 flex-shrink-0">
              {expanded ? (
                <ChevronDown className="w-5 h-5 text-[var(--text-muted)]" />
              ) : (
                <ChevronRight className="w-5 h-5 text-[var(--text-muted)]" />
              )}
            </div>
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <SeverityBadge severity={issue.severity} />
                <span className="px-2 py-0.5 bg-[var(--bg-hover)] rounded-xl text-xs text-[var(--text-muted)]">
                  {typeLabels[issue.type]}
                </span>
                {issue.occurrence_count > 1 && (
                  <span className="px-2 py-0.5 bg-[var(--warning)]/10 text-[var(--warning)] rounded-xl text-xs">
                    {issue.occurrence_count}×
                  </span>
                )}
                {issue.duplicate_of && (
                  <span className="px-2 py-0.5 bg-[var(--text-muted)]/20 text-[var(--text-muted)] rounded-xl text-xs">
                    Duplicate
                  </span>
                )}
              </div>
              
              <h3 className="text-sm font-medium text-[var(--text-primary)] mt-2 line-clamp-2">
                {issue.title}
              </h3>
              
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-2 text-xs text-[var(--text-muted)]">
                <span className="flex items-center gap-1">
                  <Server className="w-3.5 h-3.5" />
                  <span className="truncate max-w-[120px] sm:max-w-none">{issue.node_name || 'Unknown'}</span>
                </span>
                <span className="flex items-center gap-1">
                  <Clock className="w-3.5 h-3.5" />
                  {formatTimeAgo(issue.last_seen)}
                </span>
                <span className="hidden sm:flex items-center gap-1">
                  <span className="text-[var(--text-muted)]">Duration: </span>
                  {formatDuration(issue.first_seen, issue.resolved_at || undefined)}
                </span>
              </div>

              {/* Timeline - hidden on small mobile */}
              <div className="hidden sm:block">
                <IssueTimeline issue={issue} />
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 ml-7 sm:ml-0">
            <StatusBadge status={issue.status} />
            {issue.github_issue_url ? (
              <a
                href={issue.github_issue_url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => e.stopPropagation()}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] text-[var(--text-primary)] rounded-xl text-xs transition-colors min-h-[44px] sm:min-h-0"
              >
                <Github className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">GitHub</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            ) : (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onCreateGithubIssue(issue.id);
                }}
                disabled={isCreatingGithubIssue}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] text-[var(--text-primary)] rounded-xl text-xs transition-colors disabled:opacity-50 min-h-[44px] sm:min-h-0"
                title="Create a GitHub issue for this incident"
              >
                {isCreatingGithubIssue ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    <span className="hidden sm:inline">Creating...</span>
                  </>
                ) : (
                  <>
                    <Github className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">Create GitHub Issue</span>
                    <span className="sm:hidden">GitHub</span>
                  </>
                )}
              </button>
            )}
            {issue.status === 'open' && (
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onResolve(issue.id);
                }}
                disabled={isResolving}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-[var(--success)]/10 hover:bg-[var(--success)]/20 text-[var(--success)] rounded-xl text-xs font-medium transition-colors disabled:opacity-50 min-h-[44px] sm:min-h-0"
              >
                {isResolving ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    <span className="hidden sm:inline">Resolving...</span>
                  </>
                ) : (
                  <>
                    <Check className="w-3.5 h-3.5" />
                    <span className="hidden sm:inline">Resolve</span>
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      </div>

      {expanded && (
        <div className="px-4 pb-4 border-t border-[var(--border-input)]">
          <div className="pt-4 space-y-4">
            {/* Description */}
            {issue.description && (
              <div>
                <h4 className="text-xs font-medium text-[var(--text-muted)] uppercase tracking-wider mb-2">Description</h4>
                <p className="text-sm text-[var(--text-primary)]/80">{issue.description}</p>
              </div>
            )}

            {/* Diagnostics Grid */}
            <div>
              <h4 className="text-xs font-medium text-[var(--text-muted)] uppercase tracking-wider mb-2">Diagnostics</h4>
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                {diagnostics.blockHeight !== undefined && (
                  <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                    <div className="text-xs text-[var(--text-muted)]">Block Height</div>
                    <div className="text-sm font-mono text-[var(--text-primary)]">{diagnostics.blockHeight.toLocaleString()}</div>
                  </div>
                )}
                {diagnostics.peerCount !== undefined && (
                  <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                    <div className="text-xs text-[var(--text-muted)]">Peers</div>
                    <div className={`text-sm font-mono ${diagnostics.peerCount < 3 ? 'text-[var(--critical)]' : 'text-[var(--text-primary)]'}`}>
                      {diagnostics.peerCount}
                    </div>
                  </div>
                )}
                {diagnostics.cpuPercent !== undefined && (
                  <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                    <div className="text-xs text-[var(--text-muted)] flex items-center gap-1">
                      <Cpu className="w-3 h-3" /> CPU
                    </div>
                    <div className={`text-sm font-mono ${diagnostics.cpuPercent > 80 ? 'text-[var(--critical)]' : 'text-[var(--text-primary)]'}`}>
                      {diagnostics.cpuPercent}%
                    </div>
                  </div>
                )}
                {diagnostics.memoryPercent !== undefined && (
                  <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                    <div className="text-xs text-[var(--text-muted)] flex items-center gap-1">
                      <MemoryStick className="w-3 h-3" /> Memory
                    </div>
                    <div className={`text-sm font-mono ${diagnostics.memoryPercent > 90 ? 'text-[var(--critical)]' : 'text-[var(--text-primary)]'}`}>
                      {diagnostics.memoryPercent}%
                    </div>
                  </div>
                )}
                {diagnostics.diskPercent !== undefined && (
                  <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                    <div className="text-xs text-[var(--text-muted)] flex items-center gap-1">
                      <HardDrive className="w-3 h-3" /> Disk
                    </div>
                    <div className={`text-sm font-mono ${diagnostics.diskPercent > 85 ? 'text-[var(--critical)]' : diagnostics.diskPercent > 70 ? 'text-[var(--warning)]' : 'text-[var(--text-primary)]'}`}>
                      {diagnostics.diskPercent}%
                    </div>
                  </div>
                )}
                {diagnostics.rpcLatencyMs !== undefined && (
                  <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                    <div className="text-xs text-[var(--text-muted)] flex items-center gap-1">
                      <Wifi className="w-3 h-3" /> RPC Latency
                    </div>
                    <div className="text-sm font-mono text-[var(--text-primary)]">{diagnostics.rpcLatencyMs}ms</div>
                  </div>
                )}
                {diagnostics.syncPercent !== undefined && (
                  <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                    <div className="text-xs text-[var(--text-muted)]">Sync Progress</div>
                    <div className={`text-sm font-mono ${diagnostics.syncPercent >= 99 ? 'text-[var(--success)]' : 'text-[var(--warning)]'}`}>
                      {diagnostics.syncPercent}%
                    </div>
                  </div>
                )}
                <div className="bg-[var(--bg-hover)] rounded-xl p-3">
                  <div className="text-xs text-[var(--text-muted)]">Client</div>
                  <div className="text-sm text-[var(--text-primary)]">{diagnostics.clientType || issue.client_type || 'Unknown'}</div>
                </div>
              </div>
            </div>

            {/* Recent Errors */}
            {diagnostics.recentErrors && diagnostics.recentErrors.length > 0 && (
              <div>
                <h4 className="text-xs font-medium text-[var(--text-muted)] uppercase tracking-wider mb-2">Recent Errors</h4>
                <div className="bg-black/30 rounded-xl p-3 space-y-1">
                  {diagnostics.recentErrors.map((err, idx) => (
                    <div key={idx} className="text-xs font-mono text-[var(--critical)]">
                      {err}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Solution Section */}
            {hasSolution && (
              <div className="bg-[var(--accent-blue)]/5 border border-[var(--accent-blue)]/20 rounded-xl overflow-hidden">
                <button
                  onClick={() => setShowSolution(!showSolution)}
                  className="w-full flex items-center justify-between p-3 hover:bg-[var(--accent-blue)]/10 transition-colors"
                >
                  <div className="flex items-center gap-2">
                    <FileCode className="w-4 h-4 text-[var(--accent-blue)]" />
                    <span className="text-sm font-medium text-[var(--accent-blue)]">Suggested Solution</span>
                  </div>
                  {showSolution ? (
                    <ChevronDown className="w-4 h-4 text-[var(--text-muted)]" />
                  ) : (
                    <ChevronRight className="w-4 h-4 text-[var(--text-muted)]" />
                  )}
                </button>
                
                {showSolution && (
                  <div className="px-3 pb-3 space-y-3">
                    {issue.solution_description && (
                      <p className="text-sm text-[var(--text-primary)]/80">{issue.solution_description}</p>
                    )}
                    
                    {issue.solution_code && (
                      <div className="bg-black/50 rounded-xl p-3 overflow-x-auto">
                        <pre className="text-xs font-mono text-[var(--text-primary)]/80 whitespace-pre">{issue.solution_code}</pre>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* GitHub Links */}
            <div className="flex items-center gap-3">
              {issue.github_issue_url && (
                <a
                  href={issue.github_issue_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] text-[var(--text-primary)] rounded-xl text-xs transition-colors"
                >
                  <Github className="w-3.5 h-3.5" />
                  GitHub Issue
                  <ExternalLink className="w-3 h-3" />
                </a>
              )}
              {issue.github_pr_url && (
                <a
                  href={issue.github_pr_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] text-[var(--text-primary)] rounded-xl text-xs transition-colors"
                >
                  <GitPullRequest className="w-3.5 h-3.5" />
                  Pull Request
                  <ExternalLink className="w-3 h-3" />
                </a>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default function IssuesPage() {
  const [issues, setIssues] = useState<Issue[]>([]);
  const [summary, setSummary] = useState<Summary>({ open: 0, critical: 0, high: 0, resolved: 0, ignored: 0, total: 0 });
  const [resolutionStats, setResolutionStats] = useState<ResolutionStats | null>(null);
  const [trends, setTrends] = useState<TrendData[]>([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState<IssueStatus | 'all'>('open');
  const [severityFilter, setSeverityFilter] = useState<IssueSeverity | 'all'>('all');
  const [sortBy, setSortBy] = useState<IssueSortBy>('last_seen');
  const [sortOrder, setSortOrder] = useState<IssueSortOrder>('desc');
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkUpdating, setBulkUpdating] = useState(false);
  const [resolver, setResolver] = useState('');
  const [closeReason, setCloseReason] = useState('');
  const [creatingGithubId, setCreatingGithubId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; type: 'success' | 'error' } | null>(null);
  const [filtersExpanded, setFiltersExpanded] = useState(false);

  const fetchIssues = useCallback(async () => {
    try {
      const params = new URLSearchParams();
      if (statusFilter !== 'all') params.append('status', statusFilter);
      if (severityFilter !== 'all') params.append('severity', severityFilter);
      params.append('sortBy', sortBy);
      params.append('sortOrder', sortOrder);
      params.append('limit', '100');

      const res = await fetch(`/api/v1/issues?${params}`, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        setIssues(data.data);
        setSummary(data.summary);
        
        // Fetch resolution stats
        const statsRes = await fetch('/api/v1/issues/resolution-stats', { cache: 'no-store' });
        if (statsRes.ok) {
          const statsData = await statsRes.json();
          setResolutionStats(statsData.data);
        }
        
        // Fetch trends
        const trendsRes = await fetch('/api/v1/issues/trends?days=7', { cache: 'no-store' });
        if (trendsRes.ok) {
          const trendsData = await trendsRes.json();
          setTrends(trendsData.data);
        }
      }
    } catch (err) {
      console.error('Failed to fetch issues:', err);
    } finally {
      setLoading(false);
    }
  }, [statusFilter, severityFilter, sortBy, sortOrder]);

  useEffect(() => {
    fetchIssues();
    const interval = setInterval(fetchIssues, 30000);
    return () => clearInterval(interval);
  }, [fetchIssues]);

  const handleResolve = async (id: string) => {
    setResolvingId(id);
    try {
      const body = resolver.trim() ? JSON.stringify({ resolvedBy: resolver.trim() }) : undefined;
      const res = await fetch(`/api/v1/issues/${id}/resolve`, {
        method: 'POST',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body,
      });
      if (res.ok) {
        setToast({ message: 'Issue resolved successfully', type: 'success' });
        fetchIssues();
      } else {
        const err = await res.json();
        setToast({ message: err.error || 'Failed to resolve issue', type: 'error' });
      }
    } catch (err) {
      setToast({ message: 'Failed to resolve issue', type: 'error' });
    } finally {
      setResolvingId(null);
    }
  };

  const handleSelect = useCallback((id: string, checked: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  }, []);

  const filteredIssues = useMemo(() => {
    return issues.filter(issue => {
      if (statusFilter !== 'all' && issue.status !== statusFilter) return false;
      if (severityFilter !== 'all' && issue.severity !== severityFilter) return false;
      return true;
    });
  }, [issues, statusFilter, severityFilter]);

  const handleSelectAll = useCallback(() => {
    const visible = filteredIssues.map((i) => i.id);
    const allSelected = visible.every((id) => selectedIds.has(id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      visible.forEach((id) => {
        if (allSelected) {
          next.delete(id);
        } else {
          next.add(id);
        }
      });
      return next;
    });
  }, [filteredIssues, selectedIds]);

  const handleBulkUpdate = async (status: 'resolved' | 'ignored' | 'open') => {
    if (selectedIds.size === 0) return;

    // #102 — a reason is required to bulk-close/resolve issues.
    if (status === 'resolved' && !closeReason.trim()) {
      setToast({ message: 'A reason is required to resolve issues', type: 'error' });
      return;
    }

    setBulkUpdating(true);
    try {
      const res = await fetch('/api/v1/issues/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ids: Array.from(selectedIds),
          status,
          resolvedBy: resolver.trim() || undefined,
          reason: status === 'resolved' ? closeReason.trim() : undefined,
        }),
      });
      if (res.ok) {
        const label = status === 'open' ? 'active' : status;
        setToast({ message: `${selectedIds.size} issue(s) marked ${label}`, type: 'success' });
        setSelectedIds(new Set());
        if (status === 'resolved') setCloseReason('');
        fetchIssues();
      } else {
        const err = await res.json();
        setToast({ message: err.error || 'Bulk update failed', type: 'error' });
      }
    } catch (err) {
      setToast({ message: 'Bulk update failed', type: 'error' });
    } finally {
      setBulkUpdating(false);
    }
  };

  const handleCreateGithubIssue = async (id: string) => {
    setCreatingGithubId(id);
    try {
      const res = await fetch(`/api/v1/issues/${id}/github`, { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setToast({ message: 'GitHub issue created', type: 'success' });
        fetchIssues();
      } else if (res.status === 409 && data?.data?.githubIssueUrl) {
        setToast({ message: 'A GitHub issue already exists for this incident', type: 'error' });
        fetchIssues();
      } else {
        setToast({ message: data.error || 'Failed to create GitHub issue', type: 'error' });
      }
    } catch (err) {
      setToast({ message: 'Failed to create GitHub issue', type: 'error' });
    } finally {
      setCreatingGithubId(null);
    }
  };

  return (
    <DashboardLayout>
      <div className="space-y-6">
        {/* Header */}
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-medium text-[var(--text-primary)]">Issues</h1>
            <p className="text-[var(--text-muted)] mt-1">Automated issue detection and resolution tracking</p>
          </div>
          <button
            onClick={fetchIssues}
            disabled={loading}
            className="flex items-center gap-2 px-4 py-2 bg-[var(--bg-hover)] hover:bg-[var(--bg-input)] rounded-xl text-sm transition-colors disabled:opacity-50"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>

        {/* Resolution Stats */}
        {resolutionStats && <ResolutionStats stats={resolutionStats} />}

        {/* Trends Chart & Severity Breakdown */}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 bg-[var(--bg-card)]/50 border border-[var(--border-input)] rounded-xl p-4">
            <div className="flex items-center gap-2 mb-4">
              <TrendingUp className="w-5 h-5 text-[var(--accent-blue)]" />
              <span className="text-base font-medium text-[var(--text-primary)]">Issue Trends (7 Days)</span>
            </div>
            <TrendsChart data={trends} />
          </div>
          
          {resolutionStats && <SeverityBreakdown bySeverity={resolutionStats.bySeverity} />}
        </div>

        {/* Stats Cards */}
        <div className="grid grid-cols-2 md:grid-cols-6 gap-4">
          <div className="bg-[var(--bg-card)]/50 border border-[var(--border-input)] rounded-xl p-4">
            <div className="text-xs text-[var(--text-muted)] uppercase tracking-wider">Open Issues</div>
            <div className="text-2xl font-medium text-[var(--text-primary)] mt-1">{summary.open}</div>
          </div>
          <div className="bg-[var(--bg-card)]/50 border border-[var(--critical)]/20 rounded-xl p-4">
            <div className="text-xs text-[var(--critical)] uppercase tracking-wider">Critical</div>
            <div className="text-2xl font-medium text-[var(--critical)] mt-1">{summary.critical}</div>
          </div>
          <div className="bg-[var(--bg-card)]/50 border border-[var(--warning)]/20 rounded-xl p-4">
            <div className="text-xs text-[var(--warning)] uppercase tracking-wider">High</div>
            <div className="text-2xl font-medium text-[var(--warning)] mt-1">{summary.high}</div>
          </div>
          <div className="bg-[var(--bg-card)]/50 border border-[var(--success)]/20 rounded-xl p-4">
            <div className="text-xs text-[var(--success)] uppercase tracking-wider">Resolved</div>
            <div className="text-2xl font-medium text-[var(--success)] mt-1">{summary.resolved}</div>
          </div>
          <div className="bg-[var(--bg-card)]/50 border border-[var(--text-muted)]/20 rounded-xl p-4">
            <div className="text-xs text-[var(--text-muted)] uppercase tracking-wider">Ignored</div>
            <div className="text-2xl font-medium text-[var(--text-muted)] mt-1">{summary.ignored}</div>
          </div>
          <div className="bg-[var(--bg-card)]/50 border border-[var(--border-input)] rounded-xl p-4">
            <div className="text-xs text-[var(--text-muted)] uppercase tracking-wider">Total</div>
            <div className="text-2xl font-medium text-[var(--text-primary)] mt-1">{summary.total}</div>
          </div>
        </div>

        {/* Filters - Collapsible on mobile */}
        <div className="bg-[var(--bg-card)]/50 border border-[var(--border-input)] rounded-xl overflow-hidden">
          <button
            onClick={() => setFiltersExpanded(!filtersExpanded)}
            className="w-full flex items-center justify-between p-3 sm:hidden"
          >
            <div className="flex items-center gap-2">
              <Filter className="w-4 h-4 text-[var(--text-muted)]" />
              <span className="text-sm text-[var(--text-primary)]">Filters</span>
              {(statusFilter !== 'all' || severityFilter !== 'all') && (
                <span className="w-2 h-2 rounded-full bg-[var(--accent-blue)]" />
              )}
            </div>
            {filtersExpanded ? <ChevronDown className="w-4 h-4 text-[var(--text-muted)]" /> : <ChevronRight className="w-4 h-4 text-[var(--text-muted)]" />}
          </button>
          
          <div className={`${filtersExpanded ? 'block' : 'hidden'} sm:block p-3 sm:p-0 border-t sm:border-t-0 border-[var(--border-input)]`}>
            <div className="flex flex-col sm:flex-row items-start sm:items-center gap-3">
              <div className="hidden sm:flex items-center gap-2">
                <Filter className="w-4 h-4 text-[var(--text-muted)]" />
                <span className="text-sm text-[var(--text-muted)]">Filters:</span>
              </div>
              
              <select aria-label="Filter by status"
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as IssueStatus | 'all')}
                className="w-full sm:w-auto bg-[var(--bg-hover)] border border-[var(--border-input)] rounded-xl px-3 py-2 sm:py-1.5 text-sm focus:outline-none focus:border-[var(--accent-blue)] min-h-[44px]"
              >
                <option value="all">All Status</option>
                <option value="open">Open</option>
                <option value="investigating">Investigating</option>
                <option value="resolved">Resolved</option>
                <option value="ignored">Ignored</option>
              </select>

              <select aria-label="Filter by severity"
                value={severityFilter}
                onChange={(e) => setSeverityFilter(e.target.value as IssueSeverity | 'all')}
                className="w-full sm:w-auto bg-[var(--bg-hover)] border border-[var(--border-input)] rounded-xl px-3 py-2 sm:py-1.5 text-sm focus:outline-none focus:border-[var(--accent-blue)] min-h-[44px]"
              >
                <option value="all">All Severities</option>
                <option value="critical">Critical</option>
                <option value="high">High</option>
                <option value="medium">Medium</option>
                <option value="low">Low</option>
                <option value="info">Info</option>
              </select>

              {(statusFilter !== 'all' || severityFilter !== 'all') && (
                <button
                  onClick={() => {
                    setStatusFilter('all');
                    setSeverityFilter('all');
                  }}
                  className="flex items-center gap-1 px-2 py-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors"
                >
                  <X className="w-3 h-3" />
                  Clear
                </button>
              )}

              <div className="hidden sm:block w-px h-6 bg-[var(--border-input)]" />

              <div className="hidden sm:flex items-center gap-2">
                <ArrowUpDown className="w-4 h-4 text-[var(--text-muted)]" />
                <span className="text-sm text-[var(--text-muted)]">Sort:</span>
              </div>

              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as IssueSortBy)}
                aria-label="Sort issues by"
                className="w-full sm:w-auto bg-[var(--bg-hover)] border border-[var(--border-input)] rounded-xl px-3 py-2 sm:py-1.5 text-sm focus:outline-none focus:border-[var(--accent-blue)] min-h-[44px]"
              >
                {(Object.keys(sortByLabels) as IssueSortBy[]).map((key) => (
                  <option key={key} value={key}>{sortByLabels[key]}</option>
                ))}
              </select>

              <select
                value={sortOrder}
                onChange={(e) => setSortOrder(e.target.value as IssueSortOrder)}
                aria-label="Sort direction"
                className="w-full sm:w-auto bg-[var(--bg-hover)] border border-[var(--border-input)] rounded-xl px-3 py-2 sm:py-1.5 text-sm focus:outline-none focus:border-[var(--accent-blue)] min-h-[44px]"
              >
                <option value="desc">
                  {sortBy === 'severity' ? 'Least Severe First' : sortBy === 'node' || sortBy === 'status' ? 'Z → A' : 'Newest First'}
                </option>
                <option value="asc">
                  {sortBy === 'severity' ? 'Most Severe First' : sortBy === 'node' || sortBy === 'status' ? 'A → Z' : 'Oldest First'}
                </option>
              </select>
            </div>
          </div>
        </div>

        {/* Bulk Actions */}
        {filteredIssues.length > 0 && (
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 bg-[var(--bg-card)]/50 border border-[var(--border-input)] rounded-xl p-3">
            <div className="flex items-center gap-3">
              <input
                type="checkbox"
                checked={filteredIssues.length > 0 && filteredIssues.every((i) => selectedIds.has(i.id))}
                onChange={handleSelectAll}
                className="w-4 h-4 rounded-xl border-[var(--border-input)] bg-[var(--bg-hover)] text-[var(--accent-blue)] focus:ring-[var(--accent-blue)] focus:ring-offset-0 cursor-pointer"
                aria-label="Select all visible issues"
              />
              <span className="text-sm text-[var(--text-primary)]">
                {selectedIds.size} selected
              </span>
            </div>

            <div className="flex flex-col sm:flex-row items-start sm:items-center gap-3 w-full sm:w-auto">
              <div className="flex items-center gap-2 w-full sm:w-auto">
                <User className="w-4 h-4 text-[var(--text-muted)]" />
                <input
                  type="text"
                  value={resolver}
                  onChange={(e) => setResolver(e.target.value)}
                  placeholder="Resolver (optional)"
                  className="w-full sm:w-40 bg-[var(--bg-hover)] border border-[var(--border-input)] rounded-xl px-3 py-1.5 text-sm focus:outline-none focus:border-[var(--accent-blue)]"
                />
              </div>

              <div className="flex items-center gap-2 w-full sm:w-auto">
                <MessageSquare className="w-4 h-4 text-[var(--text-muted)]" />
                <input
                  type="text"
                  value={closeReason}
                  onChange={(e) => setCloseReason(e.target.value)}
                  placeholder="Reason (required to resolve)*"
                  aria-label="Reason (required to resolve)"
                  className="w-full sm:w-56 bg-[var(--bg-hover)] border border-[var(--border-input)] rounded-xl px-3 py-1.5 text-sm focus:outline-none focus:border-[var(--accent-blue)]"
                />
              </div>

              <div className="flex items-center gap-2 w-full sm:w-auto">
                <button
                  onClick={() => handleBulkUpdate('resolved')}
                  disabled={selectedIds.size === 0 || bulkUpdating}
                  title={!closeReason.trim() ? 'A reason is required to resolve issues' : undefined}
                  className="flex-1 sm:flex-none flex items-center justify-center gap-1.5 px-3 py-1.5 bg-[var(--success)]/10 hover:bg-[var(--success)]/20 text-[var(--success)] rounded-xl text-xs font-medium transition-colors disabled:opacity-50"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  Resolve
                </button>
                <button
                  onClick={() => handleBulkUpdate('ignored')}
                  disabled={selectedIds.size === 0 || bulkUpdating}
                  className="flex-1 sm:flex-none flex items-center justify-center gap-1.5 px-3 py-1.5 bg-[var(--text-muted)]/10 hover:bg-[var(--text-muted)]/20 text-[var(--text-muted)] rounded-xl text-xs font-medium transition-colors disabled:opacity-50"
                >
                  <EyeOff className="w-3.5 h-3.5" />
                  Ignore
                </button>
                <button
                  onClick={() => handleBulkUpdate('open')}
                  disabled={selectedIds.size === 0 || bulkUpdating}
                  className="flex-1 sm:flex-none flex items-center justify-center gap-1.5 px-3 py-1.5 bg-[var(--accent-blue)]/10 hover:bg-[var(--accent-blue)]/20 text-[var(--accent-blue)] rounded-xl text-xs font-medium transition-colors disabled:opacity-50"
                >
                  <Activity className="w-3.5 h-3.5" />
                  Active
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Issues List */}
        <div className="space-y-3">
          {loading && filteredIssues.length === 0 ? (
            <div className="text-center py-12">
              <RefreshCw className={`${ICON_EMPTY} mx-auto mb-4 text-[var(--text-muted)] animate-spin`} />
              <p className="text-[var(--text-muted)]">Loading issues...</p>
            </div>
          ) : filteredIssues.length === 0 ? (
            <EmptyState
              icon={<CheckCircle2 className={`${ICON_EMPTY} text-[var(--success)]`} />}
              title={statusFilter === 'open' ? 'All systems operational!' : 'No issues match the current filters'}
              description={
                statusFilter === 'open'
                  ? 'No open issues detected across your nodes. SkyNet auto-detection runs continuously in the background.'
                  : 'Try clearing your filters or switching to a different status view to see more issues.'
              }
              action={
                statusFilter !== 'all'
                  ? { label: 'Clear filters', onClick: () => { setStatusFilter('all'); setSeverityFilter('all'); } }
                  : undefined
              }
            />
          ) : (
            filteredIssues.map((issue) => (
              <IssueCard
                key={issue.id}
                issue={issue}
                selected={selectedIds.has(issue.id)}
                onSelect={handleSelect}
                onResolve={handleResolve}
                isResolving={resolvingId === issue.id}
                onCreateGithubIssue={handleCreateGithubIssue}
                isCreatingGithubIssue={creatingGithubId === issue.id}
              />
            ))
          )}
        </div>
      </div>

      {/* Toast */}
      {toast && (
        <div className={`fixed bottom-6 right-6 px-4 py-3 rounded-xl shadow-lg flex items-center gap-3 z-50 ${
          toast.type === 'success' ? 'bg-[var(--success)]/10 border border-[var(--success)]/30 text-[var(--success)]' : 'bg-[var(--critical)]/10 border border-[var(--critical)]/30 text-[var(--critical)]'
        }`}>
          {toast.type === 'success' ? (
            <CheckCircle2 className="w-5 h-5" />
          ) : (
            <AlertCircle className="w-5 h-5" />
          )}
          <span>{toast.message}</span>
          <button
            onClick={() => setToast(null)}
            className="opacity-70 hover:opacity-100"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}
    </DashboardLayout>
  );
}
