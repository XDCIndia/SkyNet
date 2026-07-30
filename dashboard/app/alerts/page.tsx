'use client';

import Link from 'next/link';
import { useEffect, useState, useCallback } from 'react';
import {
  Bell,
  Plus,
  Trash2,
  Edit2,
  CheckCircle,
  AlertTriangle,
  AlertCircle,
  MessageSquare,
  Mail,
  Globe,
  X,
  ChevronDown,
  ChevronUp,
  RefreshCw,
  Clock,
  Server,
  Cpu,
  HardDrive,
  Wifi,
  Loader2,
  HelpCircle,
  ChevronLeft,
  ChevronRight,
  Send,
  TrendingDown,
  Stethoscope,
  History as HistoryIcon,
  ListChecks,
  Lightbulb,
} from 'lucide-react';
import DashboardLayout from '@/components/DashboardLayout';
import { Button, EmptyState, LoadingState, DataState } from '@/components/ui';
import { Toast, useToast } from '@/components/ui/Toast';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import { deriveListDataState } from '@/lib/data-state';
import {
  fetchWithAdminAuth,
  getAdminToken,
  setAdminToken,
  clearAdminToken,
  MissingAdminTokenError,
} from '@/lib/admin-token';
import { explainError } from '@/lib/error-dictionary';
import { getChainConfig, listChains, DEFAULT_CHAIN_ID } from '@/lib/chains';
import { ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';

interface AlertRule {
  id: string;
  name: string;
  description?: string;
  nodeId?: string;
  nodeName?: string;
  conditionType: string;
  thresholdValue: number;
  durationMinutes: number;
  severity: 'critical' | 'warning' | 'info';
  isActive: boolean;
  channels: Array<{ id: string; name: string; channelType: string }>;
  createdAt: string;
}

interface AlertChannel {
  id: string;
  name: string;
  channelType: 'telegram' | 'email' | 'webhook';
  config: any;
  isActive: boolean;
}

interface AlertHistory {
  id: number;
  ruleId?: string;
  nodeId?: string;
  nodeName?: string;
  channelId?: string;
  channelName?: string;
  channelType?: string;
  severity: 'critical' | 'warning' | 'info';
  title: string;
  message?: string;
  status: 'firing' | 'acknowledged' | 'resolved';
  firedAt: string;
}

interface ActiveAlert {
  id: number;
  rule_id?: number;
  node_id?: string;
  node_name?: string;
  rule_name?: string;
  rule_type?: string;
  severity: 'critical' | 'warning';
  title: string;
  message?: string;
  status: 'active' | 'acknowledged' | 'resolved';
  triggered_at: string;
  acknowledged_at?: string;
  resolved_at?: string;
}

// #505 — contract event watch (snake_case mirrors the /api/v1/watches rows)
interface ContractWatch {
  id: number;
  address: string;
  topic0: string;
  event_signature: string | null;
  label: string;
  chain_id: number;
  severity: 'critical' | 'warning' | 'info';
  is_active: boolean;
  last_checked_block: number | null;
  last_match_at: string | null;
  last_error: string | null;
  consecutive_failures: number;
  created_at: string;
  updated_at: string;
}

// #727 — durable webhook delivery log row (/api/v1/alerts/webhooks/deliveries)
interface WebhookDelivery {
  id: string;
  channelId: string | null;
  channelName: string | null;
  urlHost: string;
  signed: boolean;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string;
  lastAttemptAt: string | null;
  responseStatus: number | null;
  error: string | null;
  durationMs: number | null;
  createdAt: string;
  deliveredAt: string | null;
}

const CONDITION_TYPES = [
  { value: 'node_offline', label: 'Node Offline', icon: <Server className="w-4 h-4" />, unit: 'min', unitLabel: 'minutes', description: 'Alert fires when the node has not sent a heartbeat for this many minutes.' },
  { value: 'sync_behind', label: 'Sync Behind', icon: <Clock className="w-4 h-4" />, unit: 'blocks', unitLabel: 'blocks', description: 'Alert fires when the node is more than this many blocks behind the network head.' },
  { value: 'disk_usage', label: 'Disk Usage', icon: <HardDrive className="w-4 h-4" />, unit: '%', unitLabel: '%', description: 'Alert fires when disk usage exceeds this percentage (0–100).' },
  { value: 'peer_count', label: 'Low Peer Count', icon: <Wifi className="w-4 h-4" />, unit: 'peers', unitLabel: 'peers', description: 'Alert fires when the node has fewer than this many connected peers.' },
  { value: 'cpu_usage', label: 'CPU Usage', icon: <Cpu className="w-4 h-4" />, unit: '%', unitLabel: '%', description: 'Alert fires when CPU usage exceeds this percentage (0–100).' },
  { value: 'memory_usage', label: 'Memory Usage', icon: <Server className="w-4 h-4" />, unit: '%', unitLabel: '%', description: 'Alert fires when memory usage exceeds this percentage (0–100).' },
  { value: 'stall_risk', label: 'Predicted Stall', icon: <TrendingDown className="w-4 h-4" />, unit: 'min', unitLabel: 'minutes', description: 'Alert fires when the stall predictor estimates a node will stall within this many minutes (predictive, needs ENABLE_STALL_PREDICTOR).' },
];

const SEVERITY_COLORS = {
  critical: 'bg-[var(--critical)]/10 text-[var(--critical)] border-[var(--critical)]/20',
  warning: 'bg-[var(--warning)]/10 text-[var(--warning)] border-[var(--warning)]/20',
  info: 'bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border-[var(--accent-blue)]/20',
};

function StatusBadge({ status }: { status: string }) {
  const styles = {
    firing: 'bg-[var(--critical)]/10 text-[var(--critical)]',
    acknowledged: 'bg-[var(--warning)]/10 text-[var(--warning)]',
    resolved: 'bg-[var(--success)]/10 text-[var(--success)]',
  };

  return (
    <span className={`px-2 py-0.5 text-xs font-medium rounded-xl ${styles[status as keyof typeof styles]}`}>
      {status?.charAt(0).toUpperCase() + status.slice(1)}
    </span>
  );
}

const SEVERITY_DOT_COLOR: Record<string, string> = {
  critical: 'bg-[var(--critical)]',
  warning: 'bg-[var(--warning)]',
  info: 'bg-[var(--accent-blue)]',
};

/**
 * [#101] Chronological vertical timeline for alert history — a connecting
 * line down the left edge with a severity-colored dot per alert, grouped by
 * day. Renders the same page of `history` data as the list view.
 */
function AlertTimeline({
  items,
  onDiagnose,
}: {
  items: AlertHistory[];
  onDiagnose: (nodeId: string, nodeName: string, alertTitle: string) => void;
}) {
  // Group consecutive items by calendar day, preserving the incoming order.
  const groups: { dayLabel: string; items: AlertHistory[] }[] = [];
  for (const item of items) {
    const dayLabel = new Date(item.firedAt).toLocaleDateString(undefined, {
      weekday: 'long',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
    const lastGroup = groups[groups.length - 1];
    if (lastGroup && lastGroup.dayLabel === dayLabel) {
      lastGroup.items.push(item);
    } else {
      groups.push({ dayLabel, items: [item] });
    }
  }

  return (
    <div className="space-y-6" aria-label="Alert timeline, chronological">
      {groups.map(group => (
        <div key={group.dayLabel}>
          <p className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wider mb-3">
            {group.dayLabel}
          </p>
          <div className="relative pl-6 space-y-4 border-l-2 border-[var(--border-subtle)] ml-1.5">
            {group.items.map(item => (
              <div key={item.id} className="relative">
                <span
                  className={`absolute -left-[1.78rem] top-1 w-3 h-3 rounded-full ring-2 ring-[var(--bg-body)] ${
                    SEVERITY_DOT_COLOR[item.severity] || SEVERITY_DOT_COLOR.info
                  }`}
                  aria-hidden="true"
                />
                <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-medium text-[var(--text-primary)] truncate">{item.title}</p>
                      <div className="flex flex-wrap items-center gap-2 mt-1 text-xs text-[var(--text-tertiary)]">
                        <StatusBadge status={item.status} />
                        <span>{new Date(item.firedAt).toLocaleTimeString()}</span>
                        {item.nodeName && (
                          <span className="text-[var(--accent-blue)]">{item.nodeName}</span>
                        )}
                      </div>
                      {item.message && (
                        <p className="text-sm text-[var(--text-secondary)] mt-1.5">{item.message}</p>
                      )}
                    </div>
                    {item.nodeId && (
                      <button
                        type="button"
                        onClick={() => onDiagnose(item.nodeId!, item.nodeName || 'Node', item.title)}
                        title="Run the node-doctor diagnosis for this alert's node"
                        aria-label={`Diagnose node ${item.nodeName || item.nodeId} for this alert`}
                        className="flex-shrink-0 p-1.5 min-w-[32px] min-h-[32px] flex items-center justify-center bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border border-[var(--accent-blue)]/20 rounded-xl hover:bg-[var(--accent-blue)]/20 transition-colors"
                      >
                        <Stethoscope className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * [#101] AI-diagnosis slide-over. Deliberately NOT a new LLM integration —
 * it fetches the existing deterministic node-doctor narrative
 * (services/node-doctor.ts, issue #68, already wired at
 * GET /api/v2/nodes/[id]/diagnosis and already shown as a banner on the node
 * detail page). This panel gives alerts the same "click alert → see why"
 * flow the issue asked for, reusing that service instead of inventing a
 * fake AI surface. See PR description for the reasoning.
 */
function DiagnosisPanel({
  target,
  onClose,
}: {
  target: { nodeId: string; nodeName: string; alertTitle: string } | null;
  onClose: () => void;
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [diagnosis, setDiagnosis] = useState<{
    status: 'healthy' | 'warning' | 'critical';
    narrative: string;
    recommendations: string[];
    timestamp: string;
  } | null>(null);

  useEffect(() => {
    if (!target) {
      setDiagnosis(null);
      setError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetch(`/api/v2/nodes/${target.nodeId}/diagnosis`, { cache: 'no-store' })
      .then(res => res.json().then(body => ({ ok: res.ok, body })))
      .then(({ ok, body }) => {
        if (cancelled) return;
        if (!ok || body?.error) {
          setError(body?.error || 'Diagnosis unavailable for this node.');
          setDiagnosis(null);
        } else {
          setDiagnosis(body);
        }
      })
      .catch(() => {
        if (!cancelled) setError('Network error — could not reach the diagnosis service.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [target]);

  useEffect(() => {
    if (!target) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [target, onClose]);

  if (!target) return null;

  const statusColor =
    diagnosis?.status === 'critical'
      ? 'text-[var(--critical)] border-[var(--critical)]/30 bg-[var(--critical)]/10'
      : diagnosis?.status === 'warning'
      ? 'text-[var(--warning)] border-[var(--warning)]/30 bg-[var(--warning)]/10'
      : 'text-[var(--success)] border-[var(--success)]/30 bg-[var(--success)]/10';

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <button
        type="button"
        aria-label="Close diagnosis panel"
        onClick={onClose}
        className="absolute inset-0 bg-black/50 cursor-default"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Node diagnosis for ${target.nodeName}`}
        className="relative w-full max-w-md h-full bg-[var(--bg-card)] border-l border-[var(--border-subtle)] shadow-lg overflow-y-auto"
      >
        <div className="flex items-center justify-between p-4 border-b border-[var(--border-subtle)] sticky top-0 bg-[var(--bg-card)]">
          <div className="flex items-center gap-2 min-w-0">
            <Stethoscope className="w-4 h-4 text-[var(--accent-blue)] flex-shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <h3 className="text-base font-medium text-[var(--text-primary)] truncate">Node diagnosis</h3>
              <p className="text-xs text-[var(--text-tertiary)] truncate">{target.nodeName}</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-xl flex-shrink-0"
            aria-label="Close dialog"
          >
            <X className="w-5 h-5 text-[var(--text-tertiary)]" aria-hidden="true" />
          </button>
        </div>

        <div className="p-4 space-y-4">
          <div className="flex items-start gap-2 text-xs text-[var(--text-tertiary)]">
            <AlertCircle className="w-3.5 h-3.5 mt-0.5 flex-shrink-0" aria-hidden="true" />
            <span>Triggered by alert: <span className="text-[var(--text-secondary)]">{target.alertTitle}</span></span>
          </div>

          {loading && (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="w-6 h-6 text-[var(--accent-blue)] animate-spin" aria-hidden="true" />
            </div>
          )}

          {!loading && error && (
            <div
              role="alert"
              className="flex items-start gap-2 px-3 py-2 rounded-xl border border-[var(--critical)]/30 bg-[var(--critical)]/10 text-[var(--critical)] text-sm"
            >
              <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}

          {!loading && !error && diagnosis && (
            <>
              <div className={`rounded-xl border p-3 ${statusColor}`}>
                <p className="text-xs font-medium uppercase tracking-wider mb-1">{diagnosis.status}</p>
                <p className="text-sm">{diagnosis.narrative}</p>
              </div>

              {diagnosis.recommendations.length > 0 && (
                <div>
                  <p className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wider mb-2 flex items-center gap-1.5">
                    <Lightbulb className="w-3.5 h-3.5" aria-hidden="true" />
                    Recommended next steps
                  </p>
                  <ul className="space-y-1.5">
                    {diagnosis.recommendations.map((r, i) => (
                      <li key={i} className="text-sm text-[var(--text-secondary)] flex items-start gap-2">
                        <span className="text-[var(--text-tertiary)]" aria-hidden="true">{i + 1}.</span>
                        {r}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <p className="text-xs text-[var(--text-tertiary)] pt-2 border-t border-[var(--border-subtle)]">
                Rule-based diagnosis, generated {new Date(diagnosis.timestamp).toLocaleString()}. Not an LLM —
                deterministic heuristics over sync state, peers and recent alerts (node-doctor, #68).
              </p>

              <Link
                href={`/nodes/${target.nodeId}`}
                className="inline-flex items-center gap-1.5 text-sm text-[var(--accent-blue)] hover:underline"
              >
                View full node detail
              </Link>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export default function AlertsPage() {
  const [activeTab, setActiveTab] = useState<'active' | 'rules' | 'channels' | 'history' | 'watches' | 'deliveries'>('active');
  const [rules, setRules] = useState<AlertRule[]>([]);
  const [channels, setChannels] = useState<AlertChannel[]>([]);
  const [history, setHistory] = useState<AlertHistory[]>([]);
  const [activeAlerts, setActiveAlerts] = useState<ActiveAlert[]>([]);
  const [activeAlertCount, setActiveAlertCount] = useState(0);
  const [loading, setLoading] = useState(true);
  // #889 — the active-alerts fetch used to have no error path at all: a
  // failed/erroring response just left activeAlerts at its empty-array
  // default, which then rendered as "All clear — no active alerts" (the same
  // error-conflated-with-empty shape as the /security KYC panel's
  // `.catch(() => {})` bug). Track it explicitly so a fetch failure renders
  // as an error with retry, never a false all-clear.
  const [activeAlertsError, setActiveAlertsError] = useState<string | null>(null);
  const [showRuleModal, setShowRuleModal] = useState(false);
  const [showChannelModal, setShowChannelModal] = useState(false);
  const [editingRule, setEditingRule] = useState<AlertRule | null>(null);
  const [editingChannel, setEditingChannel] = useState<AlertChannel | null>(null);
  const [expandedHistory, setExpandedHistory] = useState<Set<number>>(new Set());
  // #280 — history pagination state
  const [historyOffset, setHistoryOffset] = useState(0);
  const [historyTotal, setHistoryTotal] = useState(0);
  const HISTORY_PAGE_SIZE = 20;
  // #184 — admin token for protected /alerts/channels writes
  const [hasAdminToken, setHasAdminToken] = useState(false);
  const [showTokenInput, setShowTokenInput] = useState(false);
  const [tokenDraft, setTokenDraft] = useState('');
  // #271 — preselected node for rule creation from node detail page
  const [preselectedNodeId, setPreselectedNodeId] = useState<string>('');
  const [preselectedNodeName, setPreselectedNodeName] = useState<string>('');
  // #131 — per-channel test-fire results keyed by channel id
  type TestResult = { delivered: boolean; latencyMs: number; error?: string; testedAt: number } | 'pending';
  const [testResults, setTestResults] = useState<Record<string, TestResult>>({});
  // #505 — contract event watches
  const [watches, setWatches] = useState<ContractWatch[]>([]);
  const [showWatchModal, setShowWatchModal] = useState(false);
  // #727 — webhook delivery log + per-row replay state
  const [deliveries, setDeliveries] = useState<WebhookDelivery[]>([]);
  const [replayStates, setReplayStates] = useState<Record<string, 'pending' | 'delivered' | 'failed' | 'retried'>>({});
  // #381 — in-app toast + confirm dialog instead of native alert()/confirm()
  const { toast, showToast, clearToast } = useToast();
  const [confirmState, setConfirmState] = useState<{ title: string; message: string; onConfirm: () => void } | null>(null);
  // [#101] History timeline view toggle — chronological vertical timeline
  // alongside the existing flat list.
  const [historyView, setHistoryView] = useState<'list' | 'timeline'>('list');
  // [#101] AI diagnosis slide-over — reuses the existing node-doctor
  // narrative service (services/node-doctor.ts, issue #68) rather than
  // inventing a new LLM integration. Clicking an alert opens this panel for
  // the alert's node.
  const [diagnosisTarget, setDiagnosisTarget] = useState<{
    nodeId: string;
    nodeName: string;
    alertTitle: string;
  } | null>(null);

  const handleTestChannel = useCallback(async (channelId: string) => {
    setTestResults((prev: Record<string, TestResult>) => ({ ...prev, [channelId]: 'pending' }));
    try {
      const res = await fetchWithAdminAuth('/api/v1/alerts/channels/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channelId }),
      });
      const json = await res.json();
      if (res.ok && json.success) {
        setTestResults((prev: Record<string, TestResult>) => ({ ...prev, [channelId]: { ...json.data, testedAt: Date.now() } }));
      } else {
        const explained = explainError({ code: json.code, error: json.error, message: json.message });
        setTestResults((prev: Record<string, TestResult>) => ({ ...prev, [channelId]: { delivered: false, latencyMs: 0, error: explained.headline, testedAt: Date.now() } }));
      }
    } catch (err) {
      let errorMsg = 'Network error — check your connection.';
      if (err instanceof MissingAdminTokenError) {
        errorMsg = err.message;
      }
      setTestResults((prev: Record<string, TestResult>) => ({ ...prev, [channelId]: { delivered: false, latencyMs: 0, error: errorMsg, testedAt: Date.now() } }));
    }
  }, []);

  useEffect(() => {
    setHasAdminToken(Boolean(getAdminToken()));
  }, []);

  // #271 — read params from window.location instead of useSearchParams so the page
  // can stay client-rendered without requiring a Suspense boundary (static export
  // of the App-Router page was failing under Next.js 14 with useSearchParams).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const createRule = params.get('createRule');
    const nodeId = params.get('node_id');
    const nodeName = params.get('node_name');

    if (createRule === '1' && nodeId) {
      setPreselectedNodeId(nodeId);
      setPreselectedNodeName(nodeName ? decodeURIComponent(nodeName) : '');
      setShowRuleModal(true);
      setActiveTab('rules');
    }
  }, []);

  const fetchData = useCallback(async (offset = 0) => {
    setActiveAlertsError(null);
    try {
      // #505 — /api/v1/watches is auth-gated; attach the admin token when set,
      // otherwise the tab shows an empty list (same posture as other tabs on 401).
      const token = getAdminToken();
      const [rulesRes, channelsRes, historyRes, activeRes, watchesRes, deliveriesRes] = await Promise.all([
        fetch('/api/v1/alerts/rules'),
        fetch('/api/v1/alerts/channels'),
        fetch(`/api/v1/alerts/history?limit=${HISTORY_PAGE_SIZE}&offset=${offset}`),
        fetch('/api/v1/alerts/active?status=all&limit=50'),
        fetch('/api/v1/watches', token ? { headers: { Authorization: `Bearer ${token}` } } : undefined),
        // #727 — auth-gated delivery log; empty list when no admin token is set
        fetch('/api/v1/alerts/webhooks/deliveries?limit=50', token ? { headers: { Authorization: `Bearer ${token}` } } : undefined),
      ]);

      if (rulesRes.ok) {
        const data = await rulesRes.json();
        if (data.success) setRules(data.data);
      }

      if (channelsRes.ok) {
        const data = await channelsRes.json();
        if (data.success) setChannels(data.data);
      }

      if (historyRes.ok) {
        const data = await historyRes.json();
        if (data.success) {
          setHistory(data.data);
          setHistoryTotal(data.meta?.total || 0);
        }
      }

      if (activeRes.ok) {
        const data = await activeRes.json();
        if (data.success) {
          setActiveAlerts(data.data);
          setActiveAlertCount(data.meta?.activeCount || 0);
        } else {
          setActiveAlertsError(data.error || 'Failed to load active alerts.');
        }
      } else {
        setActiveAlertsError(`Failed to load active alerts (HTTP ${activeRes.status}).`);
      }

      if (watchesRes.ok) {
        const data = await watchesRes.json();
        if (data.success) setWatches(data.data);
      }

      if (deliveriesRes.ok) {
        const data = await deliveriesRes.json();
        if (data.success) setDeliveries(data.data);
      }
    } catch (err) {
      console.error('Error fetching alert data:', err);
      setActiveAlertsError('Network error — could not reach the alerts service.');
    } finally {
      setLoading(false);
    }
  }, [HISTORY_PAGE_SIZE]);

  const handleAcknowledge = async (id: number) => {
    try {
      // PATCH is operator-gated (#520): send the admin token.
      const res = await fetchWithAdminAuth('/api/v1/alerts/active', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, action: 'acknowledge' }),
      });
      if (res.ok) fetchData();
    } catch (err) {
      if (err instanceof MissingAdminTokenError) {
        showToast('Set your admin token at the top of the page to acknowledge alerts.', 'info');
        return;
      }
      console.error('Error acknowledging alert:', err);
    }
  };

  const handleResolve = async (id: number) => {
    try {
      // PATCH is operator-gated (#520): send the admin token.
      const res = await fetchWithAdminAuth('/api/v1/alerts/active', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, action: 'resolve' }),
      });
      if (res.ok) fetchData();
    } catch (err) {
      if (err instanceof MissingAdminTokenError) {
        showToast('Set your admin token at the top of the page to resolve alerts.', 'info');
        return;
      }
      console.error('Error resolving alert:', err);
    }
  };

  useEffect(() => {
    fetchData(historyOffset);
    const interval = setInterval(() => fetchData(historyOffset), 30000);
    return () => clearInterval(interval);
  }, [fetchData, historyOffset]);

  const handleDeleteRule = (id: string) => {
    setConfirmState({
      title: 'Delete alert rule?',
      message: 'Are you sure you want to delete this alert rule?',
      onConfirm: async () => {
        try {
          const res = await fetch(`/api/v1/alerts/rules?id=${id}`, { method: 'DELETE' });
          if (res.ok) {
            setRules(prev => prev.filter(r => r.id !== id));
          }
        } catch (err) {
          console.error('Error deleting rule:', err);
        }
      },
    });
  };

  const handleDeleteChannel = (id: string) => {
    setConfirmState({
      title: 'Delete notification channel?',
      message: 'Are you sure you want to delete this notification channel?',
      onConfirm: async () => {
        try {
          const res = await fetchWithAdminAuth(`/api/v1/alerts/channels?id=${id}`, { method: 'DELETE' });
          if (res.ok) {
            setChannels(prev => prev.filter(c => c.id !== id));
          } else if (res.status === 401) {
            showToast('Authentication failed — please re-enter your admin token at the top of the page.', 'error');
          }
        } catch (err) {
          if (err instanceof MissingAdminTokenError) {
            showToast(err.message, 'error');
          } else {
            console.error('Error deleting channel:', err);
          }
        }
      },
    });
  };

  // #505 — contract watch toggle/delete (operator-gated, admin token required)
  const handleToggleWatch = async (watch: ContractWatch) => {
    try {
      const res = await fetchWithAdminAuth(`/api/v1/watches?id=${watch.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ is_active: !watch.is_active }),
      });
      if (res.ok) {
        fetchData(historyOffset);
      } else if (res.status === 401) {
        showToast('Authentication failed — please re-enter your admin token at the top of the page.', 'error');
      }
    } catch (err) {
      if (err instanceof MissingAdminTokenError) {
        showToast(err.message, 'error');
      } else {
        console.error('Error toggling watch:', err);
      }
    }
  };

  const handleDeleteWatch = (id: number) => {
    setConfirmState({
      title: 'Delete contract watch?',
      message: 'Are you sure you want to delete this contract watch?',
      onConfirm: async () => {
        try {
          const res = await fetchWithAdminAuth(`/api/v1/watches?id=${id}`, { method: 'DELETE' });
          if (res.ok) {
            setWatches(prev => prev.filter(w => w.id !== id));
          } else if (res.status === 401) {
            showToast('Authentication failed — please re-enter your admin token at the top of the page.', 'error');
          }
        } catch (err) {
          if (err instanceof MissingAdminTokenError) {
            showToast(err.message, 'error');
          } else {
            console.error('Error deleting watch:', err);
          }
        }
      },
    });
  };

  const toggleHistoryExpand = (id: number) => {
    const newSet = new Set(expandedHistory);
    if (newSet.has(id)) {
      newSet.delete(id);
    } else {
      newSet.add(id);
    }
    setExpandedHistory(newSet);
  };

  // #727 — one-click replay of a webhook delivery row
  const handleReplayDelivery = async (id: string) => {
    setReplayStates(prev => ({ ...prev, [id]: 'pending' }));
    try {
      const res = await fetchWithAdminAuth(`/api/v1/alerts/webhooks/deliveries/${id}/replay`, {
        method: 'POST',
      });
      const json = await res.json();
      if (res.ok && json.success) {
        const outcome = json.data?.outcome === 'delivered' ? 'delivered' : 'failed';
        setReplayStates(prev => ({ ...prev, [id]: outcome }));
        showToast(outcome === 'delivered' ? 'Webhook replayed successfully.' : 'Replay sent but the endpoint did not return 2xx — it will be retried with backoff.', outcome === 'delivered' ? 'success' : 'error');
      } else {
        setReplayStates(prev => ({ ...prev, [id]: 'failed' }));
        showToast(json.error || 'Replay failed.', 'error');
      }
      fetchData(historyOffset);
    } catch (err) {
      setReplayStates(prev => ({ ...prev, [id]: 'failed' }));
      if (err instanceof MissingAdminTokenError) {
        showToast('Set your admin token at the top of the page to replay deliveries.', 'info');
      } else {
        showToast('Network error — replay failed.', 'error');
      }
    }
  };

  return (
    <DashboardLayout>
      <div className="space-y-6">
        {/* Header */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-[var(--warning)]/20 to-[var(--critical)]/20 flex items-center justify-center border border-[var(--warning)]/30">
              <Bell className={`${ICON_CARD} text-[var(--warning)]`} />
            </div>
            <div>
              <h1 className="text-base font-medium text-[var(--text-primary)]">Alert Management</h1>
              <p className="text-sm text-[var(--text-tertiary)]">Configure monitoring rules and notifications</p>
            </div>
          </div>

          <button
            onClick={() => fetchData()}
            className="p-2 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-xl transition-colors"
            aria-label="Refresh alerts"
          >
            <RefreshCw className={`w-5 h-5 text-[var(--text-tertiary)] ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          </button>
        </div>

        {/* Admin token panel (#184) — required for save/update/delete on channels */}
        <div className="flex items-center justify-between gap-3 px-3 py-2 rounded-xl border border-[var(--border-default)] bg-[var(--bg-elevated)] text-sm">
          <div className="flex items-center gap-2 text-[var(--text-secondary)]">
            <span className={`inline-block w-2 h-2 rounded-full ${hasAdminToken ? 'bg-[var(--success)]' : 'bg-[var(--text-tertiary)]'}`} />
            <span>
              Admin token:&nbsp;
              <span className="font-mono text-[var(--text-primary)]">
                {hasAdminToken ? 'set (this session)' : 'not set — required to save changes'}
              </span>
            </span>
          </div>
          <div className="flex items-center gap-2">
            {hasAdminToken && (
              <button
                onClick={() => {
                  clearAdminToken();
                  setHasAdminToken(false);
                }}
                className="px-2 py-1 text-xs rounded-xl border border-[var(--border-default)] hover:bg-[var(--bg-hover)] text-[var(--text-tertiary)]"
              >
                Clear
              </button>
            )}
            <button
              onClick={() => setShowTokenInput(s => !s)}
              className="px-2 py-1 text-xs rounded-xl border border-[var(--border-default)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)]"
            >
              {showTokenInput ? 'Cancel' : hasAdminToken ? 'Update' : 'Set token'}
            </button>
          </div>
        </div>
        {showTokenInput && (
          <div className="flex items-center gap-2 px-3 py-2 rounded-xl border border-[var(--border-default)] bg-[var(--bg-base)]">
            <input
              type="password"
              autoComplete="off"
              aria-label="Admin API token"
              placeholder="Paste an admin API key (from API_KEYS env)"
              value={tokenDraft}
              onChange={e => setTokenDraft(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && tokenDraft.trim()) {
                  setAdminToken(tokenDraft.trim());
                  setHasAdminToken(true);
                  setTokenDraft('');
                  setShowTokenInput(false);
                }
              }}
              className="flex-1 bg-transparent text-sm font-mono outline-none text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)]"
            />
            <button
              onClick={() => {
                if (!tokenDraft.trim()) return;
                setAdminToken(tokenDraft.trim());
                setHasAdminToken(true);
                setTokenDraft('');
                setShowTokenInput(false);
              }}
              className="px-3 py-1 text-xs rounded-xl bg-[var(--accent)] text-[var(--bg-base)] font-medium"
            >
              Save
            </button>
          </div>
        )}

        {/* Tabs */}
        <div className="flex items-center gap-1 bg-[var(--bg-hover)] p-1 rounded-xl w-fit" role="tablist" aria-label="Alert management views">
          {[
            { id: 'active', label: 'Active Alerts', count: activeAlertCount },
            { id: 'rules', label: 'Alert Rules', count: rules.length },
            { id: 'channels', label: 'Channels', count: channels.length },
            { id: 'history', label: 'History', count: historyTotal },
            { id: 'deliveries', label: 'Webhook Deliveries', count: deliveries.length },
            { id: 'watches', label: 'Contract Watches', count: watches.length },
          ].map(tab => (
            <button
              key={tab.id}
              id={`tab-${tab.id}`}
              role="tab"
              aria-selected={activeTab === tab.id}
              aria-controls={`panel-${tab.id}`}
              onClick={() => setActiveTab(tab.id as any)}
              className={`px-4 py-2 rounded-xl text-sm font-medium transition-all flex items-center gap-2 ${
                activeTab === tab.id
                  ? 'bg-[var(--bg-card)] text-[var(--text-primary)] shadow-sm'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {tab.label}
              <span className={`px-1.5 py-0.5 rounded-xl text-xs ${
                activeTab === tab.id ? 'bg-[var(--bg-hover)]' : 'bg-[var(--bg-card)]'
              }`}>
                {tab.count}
              </span>
            </button>
          ))}
        </div>

        {/* Active Alerts Tab */}
        {activeTab === 'active' && (
          <div role="tabpanel" id="panel-active" aria-labelledby="tab-active">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-base font-medium text-[var(--text-primary)]">
                  Active Alerts
                  {activeAlertCount > 0 && (
                    <span className="ml-2 px-2 py-0.5 text-sm font-medium rounded-full bg-[var(--critical)]/20 text-[var(--critical)]">
                      {activeAlertCount}
                    </span>
                  )}
                </h2>
                <p className="text-xs text-[var(--text-tertiary)] mt-0.5">
                  Acknowledge = seen, still investigating. Resolve = issue is fixed. Unresolved conditions re-fire after the cooldown window.
                </p>
              </div>
              <button
                onClick={() => fetchData(historyOffset)}
                className="p-2 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-xl transition-colors"
                aria-label="Refresh active alerts"
              >
                <RefreshCw className={`w-4 h-4 text-[var(--text-tertiary)] ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
              </button>
            </div>

            {/* aria-live region so screen readers announce new/resolved alerts (#117) */}
            <div
              role="region"
              aria-label="Active alerts"
              aria-live="polite"
              aria-atomic="false"
              aria-relevant="additions removals"
              className="space-y-2"
            >
              {activeAlerts.map(alert => (
                <div
                  key={alert.id}
                  className={`bg-[var(--bg-card)] rounded-xl border p-4 ${
                    alert.severity === 'critical'
                      ? 'border-[var(--critical)]/30'
                      : 'border-[var(--warning)]/30'
                  }`}
                >
                  <div className="flex items-start justify-between gap-4">
                    <div className="flex items-start gap-3 min-w-0">
                      <div className={`p-2 rounded-xl flex-shrink-0 ${SEVERITY_COLORS[alert.severity] || SEVERITY_COLORS.warning}`}>
                        {alert.severity === 'critical' ? (
                          <AlertTriangle className="w-4 h-4" />
                        ) : (
                          <AlertCircle className="w-4 h-4" />
                        )}
                      </div>
                      <div className="min-w-0">
                        <p className="font-medium text-[var(--text-primary)] truncate">{alert.title}</p>
                        {alert.message && (
                          <p className="text-sm text-[var(--text-secondary)] mt-0.5">{alert.message}</p>
                        )}
                        <div className="flex flex-wrap items-center gap-2 mt-1 text-xs text-[var(--text-tertiary)]">
                          <span className={`px-1.5 py-0.5 rounded-xl text-xs font-medium ${
                            alert.status === 'active' ? 'bg-[var(--critical)]/10 text-[var(--critical)]' :
                            alert.status === 'acknowledged' ? 'bg-[var(--warning)]/10 text-[var(--warning)]' :
                            'bg-[var(--success)]/10 text-[var(--success)]'
                          }`}>
                            {alert.status}
                          </span>
                          {alert.node_name && alert.node_id && (
                            <Link
                              href={`/nodes/${alert.node_id}`}
                              className="text-[var(--accent-blue)] hover:underline hover:text-[var(--accent-blue)]/80 transition-colors"
                            >
                              {alert.node_name}
                            </Link>
                          )}
                          {alert.node_name && !alert.node_id && (
                            <span className="text-[var(--accent-blue)]">{alert.node_name}</span>
                          )}
                          <span>{new Date(alert.triggered_at).toLocaleString()}</span>
                          {alert.rule_type && (
                            <span className="bg-[var(--bg-hover)] px-1.5 py-0.5 rounded-xl">{alert.rule_type}</span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1 flex-shrink-0">
                      {alert.status === 'active' && (
                        <button
                          onClick={() => handleAcknowledge(alert.id)}
                          title="Mark as seen. Alert stays in the active list. Channel notifications stop until the alert is resolved."
                          aria-label="Acknowledge alert — mark as seen, stop notifications"
                          className="px-3 py-1.5 text-xs font-medium bg-[var(--warning)]/10 text-[var(--warning)] border border-[var(--warning)]/20 rounded-xl hover:bg-[var(--warning)]/20 transition-colors flex items-center gap-1"
                        >
                          Acknowledge
                          <HelpCircle className="w-3 h-3 opacity-60" aria-hidden="true" />
                        </button>
                      )}
                      {alert.status !== 'resolved' && (
                        <button
                          onClick={() => handleResolve(alert.id)}
                          title="Mark as resolved. Removes from active list. Will re-fire if the underlying condition persists past the cooldown window (30 min default)."
                          aria-label="Resolve alert — mark issue as fixed, remove from active list"
                          className="px-3 py-1.5 text-xs font-medium bg-[var(--success)]/10 text-[var(--success)] border border-[var(--success)]/20 rounded-xl hover:bg-[var(--success)]/20 transition-colors flex items-center gap-1"
                        >
                          Resolve
                          <HelpCircle className="w-3 h-3 opacity-60" aria-hidden="true" />
                        </button>
                      )}
                      {alert.node_id && (
                        <button
                          onClick={() => setDiagnosisTarget({
                            nodeId: alert.node_id!,
                            nodeName: alert.node_name || 'Node',
                            alertTitle: alert.title,
                          })}
                          title="Run the node-doctor diagnosis for this alert's node — a deterministic narrative built from sync state, peers and recent alerts."
                          aria-label={`Diagnose node ${alert.node_name || alert.node_id} for this alert`}
                          className="px-3 py-1.5 text-xs font-medium bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border border-[var(--accent-blue)]/20 rounded-xl hover:bg-[var(--accent-blue)]/20 transition-colors flex items-center gap-1"
                        >
                          <Stethoscope className="w-3 h-3" aria-hidden="true" />
                          Diagnose
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ))}

              {/* #83/#889: the initial fetch used to leave activeAlerts as its
                  empty-array default, so "All clear — no active alerts" (a
                  claim about live operator-facing alert state) rendered
                  immediately on every page load, before the real data even
                  arrived — and a fetch failure had no error path at all, so
                  it degraded to the same false "all clear" (the /security
                  KYC panel's `.catch(() => {})` shape). The shared DataState
                  contract makes loading/error/empty explicit: only the
                  'empty' branch can show the "all clear" copy, and it is
                  unreachable while loading or on a fetch error. */}
              <DataState
                state={deriveListDataState({
                  loading,
                  error: activeAlertsError,
                  items: activeAlerts,
                })}
                onRetry={() => fetchData(historyOffset)}
                loading={<LoadingState variant="skeleton" rows={3} height={84} />}
                empty={{
                  icon: <CheckCircle className={`${ICON_EMPTY} text-[var(--success)]`} />,
                  title: 'All clear — no active alerts',
                  description:
                    'Your nodes are healthy. Alert evaluation runs every 5 minutes. Set up rules to get notified when something needs attention.',
                  action: { label: 'Create an alert rule', onClick: () => { setActiveTab('rules'); } },
                }}
              >
                <></>
              </DataState>
            </div>
          </div>
        )}

        {/* Rules Tab */}
        {activeTab === 'rules' && (
          <div role="tabpanel" id="panel-rules" aria-labelledby="tab-rules">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-medium text-[var(--text-primary)]">Alert Rules</h2>
              <button
                onClick={() => { setEditingRule(null); setShowRuleModal(true); }}
                className="px-4 py-2 bg-[var(--accent-blue)] text-[var(--text-primary)] rounded-xl text-sm font-medium hover:bg-[var(--accent-blue)]/90 transition-colors flex items-center gap-2"
              >
                <Plus className="w-4 h-4" />
                Add Rule
              </button>
            </div>

            <div className="space-y-3">
              {rules.map(rule => (
                <div 
                  key={rule.id}
                  className={`bg-[var(--bg-card)] rounded-xl border ${
                    rule.isActive ? 'border-[var(--border-subtle)]' : 'border-[var(--border-subtle)]/50 opacity-70'
                  } p-4`}
                >
                  <div className="flex items-start justify-between">
                    <div className="flex items-start gap-3">
                      <div className={`p-2 rounded-xl ${SEVERITY_COLORS[rule.severity]}`}>
                        {rule.severity === 'critical' && <AlertTriangle className="w-4 h-4" />}
                        {rule.severity === 'warning' && <AlertCircle className="w-4 h-4" />}
                        {rule.severity === 'info' && <Bell className="w-4 h-4" />}
                      </div>
                      
                      <div>
                        <h3 className="font-medium text-[var(--text-primary)]">{rule.name}</h3>
                        {rule.description && (
                          <p className="text-sm text-[var(--text-secondary)]">{rule.description}</p>
                        )}
                        <div className="flex flex-wrap items-center gap-2 mt-2">
                          <span className="text-xs px-2 py-0.5 bg-[var(--bg-hover)] rounded-xl">
                            {CONDITION_TYPES.find(c => c.value === rule.conditionType)?.label || rule.conditionType}
                          </span>
                          <span className="text-xs text-[var(--text-tertiary)]">
                            &gt; {rule.thresholdValue} {CONDITION_TYPES.find(c => c.value === rule.conditionType)?.unit}
                          </span>
                          <span className="text-xs text-[var(--text-tertiary)]">•</span>
                          <span className="text-xs text-[var(--text-tertiary)]">
                            for {rule.durationMinutes} min
                          </span>
                          {rule.nodeName && (
                            <>
                              <span className="text-xs text-[var(--text-tertiary)]">•</span>
                              <span className="text-xs text-[var(--accent-blue)]">{rule.nodeName}</span>
                            </>
                          )}
                        </div>

                        {rule.channels.length > 0 && (
                          <div className="flex flex-wrap items-center gap-2 mt-2">
                            <span className="text-xs text-[var(--text-tertiary)]">Channels:</span>
                            {rule.channels.map(channel => (
                              <span 
                                key={channel.id}
                                className="text-xs px-2 py-0.5 bg-[var(--bg-hover)] rounded-xl flex items-center gap-1"
                              >
                                {channel.channelType === 'telegram' && <MessageSquare className="w-3 h-3" />}
                                {channel.channelType === 'email' && <Mail className="w-3 h-3" />}
                                {channel.channelType === 'webhook' && <Globe className="w-3 h-3" />}
                                {channel.name}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1">
                      <button
                        onClick={() => { setEditingRule(rule); setShowRuleModal(true); }}
                        className="p-2 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-xl transition-colors"
                        aria-label={`Edit rule: ${rule.name}`}
                      >
                        <Edit2 className="w-4 h-4 text-[var(--text-secondary)]" aria-hidden="true" />
                      </button>
                      <button
                        onClick={() => handleDeleteRule(rule.id)}
                        className="p-2 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--critical)]/10 rounded-xl transition-colors"
                        aria-label={`Delete rule: ${rule.name}`}
                      >
                        <Trash2 className="w-4 h-4 text-[var(--critical)]" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                </div>
              ))}

              {rules.length === 0 && (
                <EmptyState
                  icon={<Bell className={ICON_EMPTY} />}
                  title="No alert rules configured"
                  description="Alert rules watch your nodes for conditions like high CPU, low peers, or block stalls, then fire notifications to your channels."
                  action={{ label: 'Create your first rule', onClick: () => { setEditingRule(null); setShowRuleModal(true); } }}
                />
              )}
            </div>
          </div>
        )}

        {/* Channels Tab */}
        {activeTab === 'channels' && (
          <div role="tabpanel" id="panel-channels" aria-labelledby="tab-channels">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-medium text-[var(--text-primary)]">Notification Channels</h2>
              <button
                onClick={() => { setEditingChannel(null); setShowChannelModal(true); }}
                disabled={!hasAdminToken}
                title={!hasAdminToken ? 'Set admin token (above) to take action.' : undefined}
                className="px-4 py-2 bg-[var(--accent-blue)] text-[var(--text-primary)] rounded-xl text-sm font-medium hover:bg-[var(--accent-blue)]/90 transition-colors flex items-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Plus className="w-4 h-4" />
                Add Channel
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {channels.map(channel => (
                <div 
                  key={channel.id}
                  className={`bg-[var(--bg-card)] rounded-xl border ${
                    channel.isActive ? 'border-[var(--border-subtle)]' : 'border-[var(--border-subtle)]/50 opacity-70'
                  } p-4`}
                >
                  <div className="flex items-start justify-between">
                    <div className="flex items-start gap-3">
                      <div className="p-2 bg-[var(--bg-hover)] rounded-xl">
                        {channel.channelType === 'telegram' && <MessageSquare className="w-5 h-5 text-[var(--accent-blue)]" />}
                        {channel.channelType === 'email' && <Mail className="w-5 h-5 text-[var(--success)]" />}
                        {channel.channelType === 'webhook' && <Globe className="w-5 h-5 text-[var(--purple)]" />}
                      </div>
                      
                      <div>
                        <h3 className="font-medium text-[var(--text-primary)]">{channel.name}</h3>
                        <p className="text-xs text-[var(--text-tertiary)] capitalize">{channel.channelType}</p>
                        
                        {channel.channelType === 'telegram' && (
                          <p className="text-xs text-[var(--text-secondary)] mt-1">Chat ID: {channel.config.chatId}</p>
                        )}
                        {channel.channelType === 'email' && (
                          <p className="text-xs text-[var(--text-secondary)] mt-1">To: {channel.config.toAddresses?.[0]}...</p>
                        )}
                        {channel.channelType === 'webhook' && (
                          <p className="text-xs text-[var(--text-secondary)] mt-1 truncate max-w-[200px]">{channel.config.url}</p>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1">
                      <button
                        onClick={() => { setEditingChannel(channel); setShowChannelModal(true); }}
                        disabled={!hasAdminToken}
                        aria-label={!hasAdminToken ? 'Set admin token to edit channel' : `Edit channel: ${channel.name}`}
                        className="p-2 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-xl transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        <Edit2 className="w-4 h-4 text-[var(--text-secondary)]" aria-hidden="true" />
                      </button>
                      <button
                        onClick={() => handleDeleteChannel(channel.id)}
                        disabled={!hasAdminToken}
                        aria-label={!hasAdminToken ? 'Set admin token to delete channel' : `Delete channel: ${channel.name}`}
                        className="p-2 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--critical)]/10 rounded-xl transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                      >
                        <Trash2 className="w-4 h-4 text-[var(--critical)]" aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  {/* #131 — Send test button + inline delivery pill */}
                  <div className="flex items-center gap-2 mt-3 pt-3 border-t border-[var(--border-subtle)]">
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={!hasAdminToken || testResults[channel.id] === 'pending'}
                      loading={testResults[channel.id] === 'pending'}
                      aria-label={!hasAdminToken ? 'Set admin token to send test alert' : `Send test alert to ${channel.name}`}
                      onClick={() => handleTestChannel(channel.id)}
                    >
                      <Send className="w-3 h-3" aria-hidden="true" />
                      Send test
                    </Button>

                    {/* Result pill */}
                    {testResults[channel.id] && testResults[channel.id] !== 'pending' && (() => {
                      const result = testResults[channel.id] as { delivered: boolean; latencyMs: number; error?: string; testedAt: number };
                      const secondsAgo = Math.round((Date.now() - result.testedAt) / 1000);
                      const timeLabel = secondsAgo < 5 ? 'just now' : `${secondsAgo}s ago`;
                      return result.delivered ? (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-[var(--success)]/10 text-[var(--success)] border border-[var(--success)]/20">
                          <CheckCircle className="w-3 h-3" aria-hidden="true" />
                          Delivered {(result.latencyMs / 1000).toFixed(1)}s ago ({timeLabel})
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-[var(--critical)]/10 text-[var(--critical)] border border-[var(--critical)]/20">
                          <AlertCircle className="w-3 h-3" aria-hidden="true" />
                          Failed: {result.error ?? 'Unknown error'}
                        </span>
                      );
                    })()}
                  </div>
                </div>
              ))}

              {channels.length === 0 && (
                <div className="col-span-2">
                  <EmptyState
                    icon={<Mail className={ICON_EMPTY} />}
                    title="No notification channels configured"
                    description="Add a Telegram bot, email address, or webhook so that alert rules have somewhere to send notifications when conditions fire."
                    action={{ label: 'Add a channel', onClick: () => { setEditingChannel(null); setShowChannelModal(true); } }}
                  />
                </div>
              )}
            </div>
          </div>
        )}

        {/* History Tab */}
        {activeTab === 'history' && (
          <div role="tabpanel" id="panel-history" aria-labelledby="tab-history">
            <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
              <h2 className="text-base font-medium text-[var(--text-primary)]">Alert History</h2>
              <div className="flex items-center gap-3">
                {historyTotal > 0 && (
                  <span className="text-xs text-[var(--text-tertiary)]">
                    Showing {historyOffset + 1}–{Math.min(historyOffset + HISTORY_PAGE_SIZE, historyTotal)} of {historyTotal}
                  </span>
                )}
                {/* [#101] List / Timeline view toggle */}
                <div className="flex items-center gap-1 bg-[var(--bg-hover)] p-1 rounded-xl" role="group" aria-label="History view">
                  <button
                    type="button"
                    onClick={() => setHistoryView('list')}
                    aria-pressed={historyView === 'list'}
                    className={`px-2.5 py-1 rounded-xl text-xs font-medium flex items-center gap-1.5 transition-colors ${
                      historyView === 'list'
                        ? 'bg-[var(--bg-card)] text-[var(--text-primary)] shadow-sm'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <ListChecks className="w-3.5 h-3.5" aria-hidden="true" />
                    List
                  </button>
                  <button
                    type="button"
                    onClick={() => setHistoryView('timeline')}
                    aria-pressed={historyView === 'timeline'}
                    className={`px-2.5 py-1 rounded-xl text-xs font-medium flex items-center gap-1.5 transition-colors ${
                      historyView === 'timeline'
                        ? 'bg-[var(--bg-card)] text-[var(--text-primary)] shadow-sm'
                        : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <HistoryIcon className="w-3.5 h-3.5" aria-hidden="true" />
                    Timeline
                  </button>
                </div>
              </div>
            </div>

            {/* Per-rule fire-count badges */}
            {history.length > 0 && (() => {
              const fireCounts: Record<string, { title: string; count: number }> = {};
              history.forEach(item => {
                const key = item.ruleId || item.title;
                if (!fireCounts[key]) fireCounts[key] = { title: item.title, count: 0 };
                fireCounts[key].count += 1;
              });
              const entries = Object.values(fireCounts).sort((a, b) => b.count - a.count);
              if (entries.length === 0) return null;
              return (
                <div className="flex flex-wrap gap-2 mb-3" aria-label="Fire count per rule (this page)">
                  {entries.map(e => (
                    <span
                      key={e.title}
                      className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-xl text-xs bg-[var(--bg-hover)] border border-[var(--border-subtle)] text-[var(--text-secondary)]"
                    >
                      <span className="font-medium text-[var(--text-primary)]">{e.count}×</span>
                      {e.title}
                    </span>
                  ))}
                </div>
              );
            })()}

            {historyView === 'list' && (
            <div className="space-y-2">
              {history.map(item => (
                <div
                  key={item.id}
                  className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] overflow-hidden"
                >
                  <button
                    type="button"
                    className="p-4 w-full text-left cursor-pointer bg-transparent border-none"
                    onClick={() => toggleHistoryExpand(item.id)}
                    aria-expanded={expandedHistory.has(item.id)}
                    aria-label={`${expandedHistory.has(item.id) ? 'Collapse' : 'Expand'} history item: ${item.title}`}
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-3">
                        <div className={`p-1.5 rounded-xl ${SEVERITY_COLORS[item.severity]}`}>
                          {item.severity === 'critical' && <AlertTriangle className="w-4 h-4" aria-hidden="true" />}
                          {item.severity === 'warning' && <AlertCircle className="w-4 h-4" aria-hidden="true" />}
                          {item.severity === 'info' && <Bell className="w-4 h-4" aria-hidden="true" />}
                        </div>

                        <div>
                          <p className="font-medium text-[var(--text-primary)]">{item.title}</p>
                          <div className="flex items-center gap-2 text-xs text-[var(--text-tertiary)]">
                            <StatusBadge status={item.status} />
                            <span>•</span>
                            <span>{new Date(item.firedAt).toLocaleString()}</span>
                            {item.nodeName && (
                              <>
                                <span>•</span>
                                <span className="text-[var(--accent-blue)]">{item.nodeName}</span>
                              </>
                            )}
                          </div>
                        </div>
                      </div>

                      <span className="p-1 flex items-center justify-center" aria-hidden="true">
                        {expandedHistory.has(item.id) ? (
                          <ChevronUp className="w-4 h-4 text-[var(--text-tertiary)]" />
                        ) : (
                          <ChevronDown className="w-4 h-4 text-[var(--text-tertiary)]" />
                        )}
                      </span>
                    </div>
                  </button>

                  {expandedHistory.has(item.id) && (
                    <div className="px-4 pb-4 border-t border-[var(--border-subtle)] space-y-3">
                      {item.message && (
                        <p className="text-sm text-[var(--text-secondary)] mt-3">{item.message}</p>
                      )}
                      {item.nodeId && (
                        <button
                          type="button"
                          onClick={() => setDiagnosisTarget({
                            nodeId: item.nodeId!,
                            nodeName: item.nodeName || 'Node',
                            alertTitle: item.title,
                          })}
                          className="px-3 py-1.5 text-xs font-medium bg-[var(--accent-blue)]/10 text-[var(--accent-blue)] border border-[var(--accent-blue)]/20 rounded-xl hover:bg-[var(--accent-blue)]/20 transition-colors flex items-center gap-1"
                        >
                          <Stethoscope className="w-3 h-3" aria-hidden="true" />
                          Diagnose node
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))}

              {history.length === 0 && (
                <EmptyState
                  icon={<CheckCircle className={`${ICON_EMPTY} text-[var(--success)]`} />}
                  title="No alert history yet"
                  description="Fired alerts will be recorded here. History lets you audit past incidents and see how quickly issues were resolved."
                  action={{ label: 'View alert rules', onClick: () => setActiveTab('rules') }}
                />
              )}
            </div>
            )}

            {/* [#101] Timeline view — chronological vertical timeline with a
                connecting line, grouped by day. Uses the same `history` page
                data as the list view (same pagination). */}
            {historyView === 'timeline' && (
              history.length === 0 ? (
                <EmptyState
                  icon={<CheckCircle className={`${ICON_EMPTY} text-[var(--success)]`} />}
                  title="No alert history yet"
                  description="Fired alerts will be recorded here. History lets you audit past incidents and see how quickly issues were resolved."
                  action={{ label: 'View alert rules', onClick: () => setActiveTab('rules') }}
                />
              ) : (
                <AlertTimeline
                  items={history}
                  onDiagnose={(nodeId, nodeName, alertTitle) => setDiagnosisTarget({ nodeId, nodeName, alertTitle })}
                />
              )
            )}

            {/* Pagination controls */}
            {historyTotal > HISTORY_PAGE_SIZE && (
              <div className="flex items-center justify-between mt-4 pt-4 border-t border-[var(--border-subtle)]">
                <button
                  onClick={() => {
                    const newOffset = Math.max(0, historyOffset - HISTORY_PAGE_SIZE);
                    setHistoryOffset(newOffset);
                    fetchData(newOffset);
                  }}
                  disabled={historyOffset === 0}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] text-sm text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                  aria-label="Previous page"
                >
                  <ChevronLeft className="w-4 h-4" />
                  Previous
                </button>
                <span className="text-xs text-[var(--text-tertiary)]">
                  Page {Math.floor(historyOffset / HISTORY_PAGE_SIZE) + 1} of {Math.ceil(historyTotal / HISTORY_PAGE_SIZE)}
                </span>
                <button
                  onClick={() => {
                    const newOffset = historyOffset + HISTORY_PAGE_SIZE;
                    setHistoryOffset(newOffset);
                    fetchData(newOffset);
                  }}
                  disabled={historyOffset + HISTORY_PAGE_SIZE >= historyTotal}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-[var(--border-subtle)] text-sm text-[var(--text-primary)] hover:bg-[var(--bg-hover)] disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                  aria-label="Next page"
                >
                  Next
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            )}
          </div>
        )}

        {/* Webhook Deliveries Tab (#727) */}
        {activeTab === 'deliveries' && (
          <div role="tabpanel" id="panel-deliveries" aria-labelledby="tab-deliveries">
            <div className="flex items-center justify-between mb-3">
              <div>
                <h2 className="text-base font-medium text-[var(--text-primary)]">Webhook Deliveries</h2>
                <p className="text-xs text-[var(--text-tertiary)] mt-0.5">
                  Durable delivery log — failed deliveries retry automatically with exponential backoff. Replay re-sends the exact signed payload.
                </p>
              </div>
            </div>

            <div className="space-y-2">
              {deliveries.map(delivery => {
                const statusStyles = {
                  delivered: 'bg-[var(--success)]/10 text-[var(--success)]',
                  pending: 'bg-[var(--warning)]/10 text-[var(--warning)]',
                  failed: 'bg-[var(--critical)]/10 text-[var(--critical)]',
                } as const;
                const replayState = replayStates[delivery.id];
                return (
                  <div
                    key={delivery.id}
                    className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-4"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <span className={`px-2 py-0.5 text-xs font-medium rounded-xl ${statusStyles[delivery.status]}`}>
                          {delivery.status}
                        </span>
                        <div className="min-w-0">
                          <p className="font-medium text-[var(--text-primary)] truncate">
                            {delivery.channelName || 'Ad-hoc / env webhook'}
                            <span className="ml-2 text-xs font-normal text-[var(--text-tertiary)] font-mono">{delivery.urlHost}</span>
                          </p>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[var(--text-tertiary)]">
                            <span>attempt {delivery.attempts}/{delivery.maxAttempts}</span>
                            {delivery.signed && <span>· HMAC signed</span>}
                            {delivery.responseStatus !== null && <span>· HTTP {delivery.responseStatus}</span>}
                            {delivery.durationMs !== null && <span>· <span className="font-mono-nums">{delivery.durationMs}ms</span></span>}
                            <span>· {new Date(delivery.createdAt).toLocaleString()}</span>
                            {delivery.status === 'pending' && delivery.attempts > 0 && (
                              <span>· next retry {new Date(delivery.nextAttemptAt).toLocaleTimeString()}</span>
                            )}
                          </div>
                          {delivery.error && (
                            <p className="text-xs text-[var(--critical)] mt-1 truncate" title={delivery.error}>{delivery.error}</p>
                          )}
                        </div>
                      </div>

                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={!hasAdminToken || replayState === 'pending'}
                        loading={replayState === 'pending'}
                        aria-label={!hasAdminToken ? 'Set admin token to replay delivery' : `Replay webhook delivery ${delivery.id}`}
                        onClick={() => handleReplayDelivery(delivery.id)}
                      >
                        <RefreshCw className="w-3 h-3" aria-hidden="true" />
                        Replay
                      </Button>
                    </div>
                  </div>
                );
              })}

              {deliveries.length === 0 && (
                <EmptyState
                  icon={<Globe className={ICON_EMPTY} />}
                  title="No webhook deliveries yet"
                  description={hasAdminToken
                    ? 'Webhook alerts will appear here once a webhook channel fires. Use "Send test" on a webhook channel to try it out.'
                    : 'Set your admin token at the top of the page to view the webhook delivery log.'}
                />
              )}
            </div>
          </div>
        )}

        {/* Contract Watches Tab (#505) */}
        {activeTab === 'watches' && (
          <div role="tabpanel" id="panel-watches" aria-labelledby="tab-watches">
            <div className="flex items-center justify-between mb-3">
              <div>
                <h2 className="text-base font-medium text-[var(--text-primary)]">Contract Watches</h2>
                <p className="text-xs text-[var(--text-tertiary)] mt-0.5">
                  Fire an alert whenever a watched contract emits a matching event (eth_getLogs, polled every 60 s).
                </p>
              </div>
              <Button onClick={() => setShowWatchModal(true)}>
                <Plus className="w-4 h-4 mr-1.5" aria-hidden="true" />
                New Watch
              </Button>
            </div>

            <div className="space-y-2">
              {watches.map(watch => {
                const errored = watch.is_active && watch.last_error != null;
                return (
                  <div
                    key={watch.id}
                    className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-4"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className={`p-1.5 rounded-xl ${SEVERITY_COLORS[watch.severity]}`}>
                          {watch.severity === 'critical' && <AlertTriangle className="w-4 h-4" aria-hidden="true" />}
                          {watch.severity === 'warning' && <AlertCircle className="w-4 h-4" aria-hidden="true" />}
                          {watch.severity === 'info' && <Bell className="w-4 h-4" aria-hidden="true" />}
                        </div>
                        <div className="min-w-0">
                          <p className="font-medium text-[var(--text-primary)] truncate">{watch.label}</p>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[var(--text-tertiary)]">
                            <span className="font-mono" title={watch.address}>
                              {watch.address.slice(0, 10)}…{watch.address.slice(-6)}
                            </span>
                            <span>•</span>
                            <span className="font-mono truncate" title={watch.topic0}>
                              {watch.event_signature || `${watch.topic0.slice(0, 12)}…`}
                            </span>
                            <span>•</span>
                            <span>{getChainConfig(watch.chain_id).network}</span>
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 flex-shrink-0">
                        {errored ? (
                          <span
                            className="px-2 py-0.5 text-xs font-medium rounded-xl bg-[var(--critical)]/10 text-[var(--critical)]"
                            title={watch.last_error ?? ''}
                          >
                            RPC error ×{watch.consecutive_failures}
                          </span>
                        ) : watch.is_active ? (
                          <span className="px-2 py-0.5 text-xs font-medium rounded-xl bg-[var(--success)]/10 text-[var(--success)]">
                            watching
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 text-xs font-medium rounded-xl bg-[var(--bg-hover)] text-[var(--text-tertiary)]">
                            paused
                          </span>
                        )}
                        <button
                          onClick={() => handleToggleWatch(watch)}
                          className="px-3 py-1.5 text-xs rounded-xl border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors"
                          aria-label={`${watch.is_active ? 'Pause' : 'Resume'} watch ${watch.label}`}
                        >
                          {watch.is_active ? 'Pause' : 'Resume'}
                        </button>
                        <button
                          onClick={() => handleDeleteWatch(watch.id)}
                          className="p-2 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--critical)]/10 rounded-xl transition-colors"
                          aria-label={`Delete watch ${watch.label}`}
                        >
                          <Trash2 className="w-4 h-4 text-[var(--critical)]" aria-hidden="true" />
                        </button>
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-x-4 gap-y-0.5 mt-2 text-xs text-[var(--text-tertiary)]">
                      <span>
                        Cursor: block{' '}
                        <span className="font-mono-nums">
                          {watch.last_checked_block != null ? watch.last_checked_block.toLocaleString() : 'not started'}
                        </span>
                      </span>
                      {watch.last_match_at && (
                        <span>Last match: {new Date(watch.last_match_at).toLocaleString()}</span>
                      )}
                      {errored && <span className="text-[var(--critical)]">{watch.last_error}</span>}
                    </div>
                  </div>
                );
              })}

              {watches.length === 0 && (
                <EmptyState
                  icon={<Globe className={`${ICON_EMPTY} text-[var(--accent-blue)]`} />}
                  title="No contract watches yet"
                  description="Watch a contract event (e.g. Transfer on a token contract) and get alerted through your normal channels the moment it fires on-chain. Requires the admin token to list and create watches."
                  action={{ label: 'Create a watch', onClick: () => setShowWatchModal(true) }}
                />
              )}
            </div>
          </div>
        )}
      </div>

      {/* Rule Modal */}
      {showRuleModal && (
        <RuleModal
          rule={editingRule}
          channels={channels}
          preselectedNodeId={preselectedNodeId}
          preselectedNodeName={preselectedNodeName}
          onClose={() => {
            setShowRuleModal(false);
            setPreselectedNodeId('');
            setPreselectedNodeName('');
          }}
          onSave={() => {
            setShowRuleModal(false);
            setPreselectedNodeId('');
            setPreselectedNodeName('');
            fetchData();
          }}
        />
      )}

      {/* Channel Modal */}
      {showChannelModal && (
        <ChannelModal
          channel={editingChannel}
          hasAdminToken={hasAdminToken}
          onClose={() => setShowChannelModal(false)}
          onSave={() => { setShowChannelModal(false); fetchData(); }}
        />
      )}

      {/* Contract Watch Modal (#505) */}
      {showWatchModal && (
        <WatchModal
          onClose={() => setShowWatchModal(false)}
          onSave={() => { setShowWatchModal(false); fetchData(historyOffset); }}
        />
      )}

      {/* [#101] AI-diagnosis slide-over */}
      <DiagnosisPanel target={diagnosisTarget} onClose={() => setDiagnosisTarget(null)} />

      {/* #381 — in-app toast + confirm dialog */}
      {toast && <Toast message={toast.message} type={toast.type} onClose={clearToast} />}
      <ConfirmDialog
        open={confirmState !== null}
        title={confirmState?.title ?? ''}
        message={confirmState?.message ?? ''}
        onConfirm={() => {
          const action = confirmState?.onConfirm;
          setConfirmState(null);
          action?.();
        }}
        onCancel={() => setConfirmState(null)}
      />
    </DashboardLayout>
  );
}

// Contract Watch Modal Component (#505)
function WatchModal({ onClose, onSave }: {
  onClose: () => void;
  onSave: () => void;
}) {
  const [form, setForm] = useState({
    label: '',
    address: '',
    eventSignature: '',
    topic0: '',
    chainId: DEFAULT_CHAIN_ID,
    severity: 'warning' as 'critical' | 'warning' | 'info',
  });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);

    try {
      const body: Record<string, unknown> = {
        label: form.label.trim(),
        address: form.address.trim(),
        chain_id: form.chainId,
        severity: form.severity,
      };
      // Prefer the signature when both are given; the server hashes it.
      if (form.eventSignature.trim()) body.event_signature = form.eventSignature.trim();
      else if (form.topic0.trim()) body.topic0 = form.topic0.trim();

      const res = await fetchWithAdminAuth('/api/v1/watches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (res.ok) {
        onSave();
        return;
      }

      let errorMessage = `Save failed (${res.status})`;
      try {
        const errData = await res.json();
        const explained = explainError({ code: errData?.code, error: errData?.error, message: errData?.message });
        errorMessage = explained.nextStep
          ? `${explained.headline} ${explained.nextStep}`
          : explained.headline;
      } catch {
        if (res.status === 400) errorMessage = 'Validation error — check your inputs below.';
        else if (res.status === 401) errorMessage = 'Authentication failed — re-enter your admin token at the top of the page.';
        else if (res.status >= 500) errorMessage = 'Server error — please try again in a moment.';
      }
      setSaveError(errorMessage);
    } catch (err) {
      if (err instanceof MissingAdminTokenError) {
        setSaveError(err.message);
      } else {
        console.error('Error saving watch:', err);
        setSaveError('Network error — check your connection and try again.');
      }
    } finally {
      setSaving(false);
    }
  };

  const inputClass =
    'w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] w-full max-w-lg max-h-[90vh] overflow-auto">
        <div className="flex items-center justify-between p-4 border-b border-[var(--border-subtle)]">
          <h3 className="text-base font-medium text-[var(--text-primary)]">New Contract Watch</h3>
          <button onClick={onClose} className="p-1 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-xl" aria-label="Close dialog">
            <X className="w-5 h-5 text-[var(--text-tertiary)]" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-4 space-y-4">
          {saveError && (
            <div
              role="alert"
              className="flex items-start gap-2 px-3 py-2 rounded-xl border border-[var(--critical)]/30 bg-[var(--critical)]/10 text-[var(--critical)] text-sm"
            >
              <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" aria-hidden="true" />
              <span>{saveError}</span>
            </div>
          )}

          <div>
            <label htmlFor="alert-rule-label" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Label *</label>
            <input
              id="alert-rule-label"
              type="text"
              value={form.label}
              onChange={e => setForm({ ...form, label: e.target.value })}
              required
              maxLength={120}
              placeholder="e.g. USDT large transfers"
              className={inputClass}
            />
          </div>

          <div>
            <label htmlFor="alert-rule-address" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Contract Address *</label>
            <input
              id="alert-rule-address"
              type="text"
              value={form.address}
              onChange={e => setForm({ ...form, address: e.target.value })}
              required
              placeholder="0x… or xdc…"
              className={`${inputClass} font-mono`}
            />
          </div>

          <div>
            <label htmlFor="alert-rule-event-signature" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">
              Event Signature <span className="text-[var(--text-tertiary)] font-normal">(or paste topic0 below)</span>
            </label>
            <input
              id="alert-rule-event-signature"
              type="text"
              value={form.eventSignature}
              onChange={e => setForm({ ...form, eventSignature: e.target.value })}
              placeholder="Transfer(address,address,uint256)"
              className={`${inputClass} font-mono`}
            />
          </div>

          <div>
            <label htmlFor="alert-rule-topic0" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">topic0 (raw)</label>
            <input
              id="alert-rule-topic0"
              type="text"
              value={form.topic0}
              onChange={e => setForm({ ...form, topic0: e.target.value })}
              placeholder="0xddf252ad…"
              disabled={form.eventSignature.trim().length > 0}
              className={`${inputClass} font-mono disabled:opacity-40`}
            />
            <p className="text-xs text-[var(--text-tertiary)] mt-1">
              Exactly one of signature / topic0 is required. The signature is hashed (keccak256) server-side.
            </p>
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              <label htmlFor="alert-rule-chain" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Chain</label>
              <select
                id="alert-rule-chain"
                value={form.chainId}
                onChange={e => setForm({ ...form, chainId: Number(e.target.value) })}
                className={inputClass}
              >
                {/* #826: options come from the chain registry (lib/chains.ts)
                    instead of a hardcoded pair — every registered chain is
                    offered, not just mainnet/apothem. A watch still requires
                    a chain with a configured RPC endpoint; the server
                    validates that and reports a clear error otherwise. */}
                {listChains().map((cfg) => (
                  <option key={cfg.chainId} value={cfg.chainId}>
                    {cfg.name} ({cfg.chainId})
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="alert-rule-severity" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Severity</label>
              <select
                id="alert-rule-severity"
                value={form.severity}
                onChange={e => setForm({ ...form, severity: e.target.value as 'critical' | 'warning' | 'info' })}
                className={inputClass}
              >
                <option value="critical">Critical</option>
                <option value="warning">Warning</option>
                <option value="info">Info</option>
              </select>
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl border border-[var(--border-subtle)] text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] transition-colors"
            >
              Cancel
            </button>
            <Button type="submit" disabled={saving}>
              {saving && <Loader2 className="w-4 h-4 mr-1.5 animate-spin" aria-hidden="true" />}
              Create Watch
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
}

// Rule Modal Component
function RuleModal({ rule, channels, preselectedNodeId, preselectedNodeName, onClose, onSave }: {
  rule: AlertRule | null;
  channels: AlertChannel[];
  preselectedNodeId?: string;
  preselectedNodeName?: string;
  onClose: () => void;
  onSave: () => void;
}) {
  const [form, setForm] = useState({
    name: rule?.name || '',
    description: rule?.description || '',
    nodeId: rule?.nodeId || preselectedNodeId || '',
    conditionType: rule?.conditionType || 'node_offline',
    thresholdValue: rule?.thresholdValue || 5,
    durationMinutes: rule?.durationMinutes || 5,
    severity: rule?.severity || 'warning',
    isActive: rule?.isActive ?? true,
    channelIds: rule?.channels.map(c => c.id) || [],
  });
  const [saving, setSaving] = useState(false);
  // #284 — inline error state; modal stays open and form is preserved on failure
  const [saveError, setSaveError] = useState<string | null>(null);

  const selectedCondition = CONDITION_TYPES.find(c => c.value === form.conditionType);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);

    try {
      const url = '/api/v1/alerts/rules';
      const method = rule ? 'PUT' : 'POST';
      const body = rule ? { ...form, id: rule.id } : form;

      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (res.ok) {
        onSave();
        return;
      }

      // #284 — surface error inline via error dictionary (#123), do not close modal
      let errorMessage = `Save failed (${res.status})`;
      try {
        const errData = await res.json();
        const explained = explainError({ code: errData?.code, error: errData?.error, message: errData?.message });
        errorMessage = explained.nextStep
          ? `${explained.headline} ${explained.nextStep}`
          : explained.headline;
      } catch {
        // response body not JSON — fall through to status-derived message
        if (res.status === 400) errorMessage = 'Validation error — check your inputs below.';
        else if (res.status === 401) errorMessage = 'Authentication failed — re-enter your admin token at the top of the page.';
        else if (res.status >= 500) errorMessage = 'Server error — please try again in a moment.';
      }

      setSaveError(errorMessage);
    } catch (err) {
      console.error('Error saving rule:', err);
      setSaveError('Network error — check your connection and try again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] w-full max-w-lg max-h-[90vh] overflow-auto">
        <div className="flex items-center justify-between p-4 border-b border-[var(--border-subtle)]">
          <h3 className="text-base font-medium text-[var(--text-primary)]">
            {rule ? 'Edit Alert Rule' : 'New Alert Rule'}
          </h3>
          <button onClick={onClose} className="p-1 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-xl" aria-label="Close dialog">
            <X className="w-5 h-5 text-[var(--text-tertiary)]" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-4 space-y-4">
          {/* #284 — inline error banner; role=alert ensures screen readers announce it */}
          {saveError && (
            <div
              role="alert"
              className="flex items-start gap-2 px-3 py-2 rounded-xl border border-[var(--critical)]/30 bg-[var(--critical)]/10 text-[var(--critical)] text-sm"
            >
              <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" aria-hidden="true" />
              <span>{saveError}</span>
            </div>
          )}

          <div>
            <label htmlFor="alert-rule-name" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Rule Name *</label>
            <input
              id="alert-rule-name"
              type="text"
              value={form.name}
              onChange={e => setForm({ ...form, name: e.target.value })}
              required
              className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
            />
          </div>

          <div>
            <label htmlFor="alert-rule-description" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Description</label>
            <textarea
              id="alert-rule-description"
              value={form.description}
              onChange={e => setForm({ ...form, description: e.target.value })}
              rows={2}
              className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
            />
          </div>

          {preselectedNodeName && (
            <div className="p-3 bg-[var(--accent-blue)]/10 border border-[var(--accent-blue)]/20 rounded-xl">
              <p className="text-sm text-[var(--text-primary)]">
                Monitoring node: <span className="font-medium">{preselectedNodeName}</span>
              </p>
            </div>
          )}

          <div>
            <label htmlFor="alert-condition-type" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Condition *</label>
            <select
              id="alert-condition-type"
              value={form.conditionType}
              onChange={e => setForm({ ...form, conditionType: e.target.value })}
              className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
            >
              {CONDITION_TYPES.map(type => (
                <option key={type.value} value={type.value}>{type.label}</option>
              ))}
            </select>
            {/* #274 — plain-English explanation of what this condition type measures */}
            {selectedCondition?.description && (
              <p className="mt-1 text-xs text-[var(--text-tertiary)]">{selectedCondition.description}</p>
            )}
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div>
              {/* #274 — label shows unit so operator knows what "5" means */}
              <label className="block text-sm font-medium text-[var(--text-secondary)] mb-1">
                Threshold *{selectedCondition ? ` (${selectedCondition.unitLabel})` : ''}
              </label>
              <div className="flex items-center gap-2">
                <input
                  type="number"
                  value={form.thresholdValue}
                  onChange={e => setForm({ ...form, thresholdValue: parseFloat(e.target.value) })}
                  required
                  min={1}
                  className="flex-1 px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                />
                {selectedCondition && (
                  <span className="text-sm text-[var(--text-tertiary)] whitespace-nowrap" aria-hidden="true">
                    {selectedCondition.unit}
                  </span>
                )}
              </div>
            </div>
            <div>
              <label htmlFor="alert-duration-minutes" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Duration (min) *</label>
              <input
                id="alert-duration-minutes"
                type="number"
                value={form.durationMinutes}
                onChange={e => setForm({ ...form, durationMinutes: parseInt(e.target.value) })}
                required
                min={1}
                className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
              />
            </div>
          </div>

          <div>
            <span className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Severity *</span>
            <div className="flex gap-2">
              {(['critical', 'warning', 'info'] as const).map(sev => (
                <button
                  key={sev}
                  type="button"
                  onClick={() => setForm({ ...form, severity: sev })}
                  className={`flex-1 px-3 py-2 rounded-xl border text-sm font-medium capitalize transition-all ${
                    form.severity === sev
                      ? `border-[var(--accent-blue)] bg-[var(--accent-blue)]/10 text-[var(--accent-blue)]`
                      : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--accent-blue)]/50'
                  }`}
                >
                  {sev}
                </button>
              ))}
            </div>
          </div>

          <div>
            <span className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Notification Channels</span>
            <div className="space-y-2">
              {channels.map(channel => (
                <label key={channel.id} className="flex items-center gap-2 p-2 rounded-xl border border-[var(--border-subtle)] cursor-pointer hover:bg-[var(--bg-hover)]">
                  <input
                    type="checkbox"
                    checked={form.channelIds.includes(channel.id)}
                    onChange={e => {
                      if (e.target.checked) {
                        setForm({ ...form, channelIds: [...form.channelIds, channel.id] });
                      } else {
                        setForm({ ...form, channelIds: form.channelIds.filter(id => id !== channel.id) });
                      }
                    }}
                    className="rounded-xl"
                  />
                  <span className="text-sm text-[var(--text-primary)]">{channel.name}</span>
                  <span className="text-xs text-[var(--text-tertiary)] capitalize">({channel.channelType})</span>
                </label>
              ))}
              {channels.length === 0 && (
                <p className="text-sm text-[var(--text-tertiary)]">No channels available. Add a channel first.</p>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <input
              type="checkbox"
              id="isActive"
              checked={form.isActive}
              onChange={e => setForm({ ...form, isActive: e.target.checked })}
              className="rounded-xl"
            />
            <label htmlFor="isActive" className="text-sm text-[var(--text-secondary)]">Active</label>
          </div>

          <div className="flex gap-3 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 px-4 py-2 bg-[var(--bg-hover)] text-[var(--text-primary)] rounded-xl font-medium"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving || !form.name}
              className="flex-1 px-4 py-2 bg-[var(--accent-blue)] text-[var(--text-primary)] rounded-xl font-medium disabled:opacity-50 flex items-center justify-center gap-2"
            >
              {saving && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
              {saving ? 'Saving…' : rule ? 'Update' : 'Create'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// Channel Modal Component
function ChannelModal({ channel, hasAdminToken, onClose, onSave }: {
  channel: AlertChannel | null;
  hasAdminToken: boolean;
  onClose: () => void;
  onSave: () => void;
}) {
  const [channelType, setChannelType] = useState<'telegram' | 'email' | 'webhook'>(channel?.channelType || 'telegram');
  const [form, setForm] = useState({
    name: channel?.name || '',
    isActive: channel?.isActive ?? true,
    // Telegram
    botToken: channel?.config?.botToken || '',
    chatId: channel?.config?.chatId || '',
    // Email
    smtpHost: channel?.config?.smtpHost || '',
    smtpPort: channel?.config?.smtpPort || 587,
    username: channel?.config?.username || '',
    password: channel?.config?.password || '',
    fromAddress: channel?.config?.fromAddress || '',
    toAddresses: channel?.config?.toAddresses?.join(', ') || '',
    useTls: channel?.config?.useTls ?? true,
    // Webhook
    url: channel?.config?.url || '',
    method: channel?.config?.method || 'POST',
    secret: channel?.config?.secret || '',
  });
  const [saving, setSaving] = useState(false);
  // #381 — inline error banner instead of native alert() (matches WatchModal/RuleModal)
  const [saveError, setSaveError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveError(null);

    let config: any = {};
    if (channelType === 'telegram') {
      config = { botToken: form.botToken, chatId: form.chatId };
    } else if (channelType === 'email') {
      config = {
        smtpHost: form.smtpHost,
        smtpPort: form.smtpPort,
        username: form.username,
        password: form.password,
        fromAddress: form.fromAddress,
        toAddresses: form.toAddresses.split(',').map((s: string) => s.trim()).filter(Boolean),
        useTls: form.useTls,
      };
    } else if (channelType === 'webhook') {
      config = { url: form.url, method: form.method, secret: form.secret || undefined };
    }

    try {
      const url = '/api/v1/alerts/channels';
      const method = channel ? 'PUT' : 'POST';
      const body = channel
        ? { id: channel.id, name: form.name, channelType, config, isActive: form.isActive }
        : { name: form.name, channelType, config, isActive: form.isActive };

      const res = await fetchWithAdminAuth(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (res.ok) {
        onSave();
      } else {
        // #123 — use error dictionary for friendly message
        try {
          const errData = await res.json();
          const explained = explainError({ code: errData?.code, error: errData?.error, message: errData?.message });
          const msg = explained.nextStep
            ? `${explained.headline} ${explained.nextStep}`
            : explained.headline;
          setSaveError(msg);
        } catch {
          if (res.status === 401) {
            setSaveError('Authentication failed — please re-enter your admin token at the top of the page.');
          } else {
            setSaveError(`Save failed (${res.status}). Please try again.`);
          }
        }
      }
    } catch (err) {
      if (err instanceof MissingAdminTokenError) {
        setSaveError(err.message);
        return;
      }
      console.error('Error saving channel:', err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] w-full max-w-lg max-h-[90vh] overflow-auto">
        <div className="flex items-center justify-between p-4 border-b border-[var(--border-subtle)]">
          <h3 className="text-base font-medium text-[var(--text-primary)]">
            {channel ? 'Edit Channel' : 'New Notification Channel'}
          </h3>
          <button onClick={onClose} className="p-1 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-xl" aria-label="Close dialog">
            <X className="w-5 h-5 text-[var(--text-tertiary)]" aria-hidden="true" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-4 space-y-4">
          {saveError && (
            <div
              role="alert"
              className="flex items-start gap-2 px-3 py-2 rounded-xl border border-[var(--critical)]/30 bg-[var(--critical)]/10 text-[var(--critical)] text-sm"
            >
              <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0" aria-hidden="true" />
              <span>{saveError}</span>
            </div>
          )}

          {/* Channel Type */}
          {!channel && (
            <div>
              <span className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Channel Type *</span>
              <div className="grid grid-cols-3 gap-2">
                {[
                  { id: 'telegram', icon: <MessageSquare className="w-4 h-4" />, label: 'Telegram' },
                  { id: 'email', icon: <Mail className="w-4 h-4" />, label: 'Email' },
                  { id: 'webhook', icon: <Globe className="w-4 h-4" />, label: 'Webhook' },
                ].map(type => (
                  <button
                    key={type.id}
                    type="button"
                    onClick={() => setChannelType(type.id as any)}
                    className={`flex flex-col items-center gap-1 p-3 rounded-xl border text-sm transition-all ${
                      channelType === type.id
                        ? 'border-[var(--accent-blue)] bg-[var(--accent-blue)]/10 text-[var(--accent-blue)]'
                        : 'border-[var(--border-subtle)] text-[var(--text-secondary)] hover:border-[var(--accent-blue)]/50'
                    }`}
                  >
                    {type.icon}
                    {type.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div>
            <label htmlFor="alert-channel-name" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Channel Name *</label>
            <input
              id="alert-channel-name"
              type="text"
              value={form.name}
              onChange={e => setForm({ ...form, name: e.target.value })}
              required
              className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
            />
          </div>

          {/* Telegram Fields */}
          {channelType === 'telegram' && (
            <>
              <div>
                <label htmlFor="telegram-bot-token" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Bot Token *</label>
                <input
                  id="telegram-bot-token"
                  type="text"
                  value={form.botToken}
                  onChange={e => setForm({ ...form, botToken: e.target.value })}
                  required
                  placeholder="123456789:ABCdefGHIjklMNOpqrsTUVwxyz"
                  className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                />
              </div>
              <div>
                <label htmlFor="telegram-chat-id" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Chat ID *</label>
                <input
                  id="telegram-chat-id"
                  type="text"
                  value={form.chatId}
                  onChange={e => setForm({ ...form, chatId: e.target.value })}
                  required
                  placeholder="-1001234567890"
                  className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                />
              </div>
            </>
          )}

          {/* Email Fields */}
          {channelType === 'email' && (
            <>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label htmlFor="smtp-host" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">SMTP Host *</label>
                  <input
                    id="smtp-host"
                    type="text"
                    value={form.smtpHost}
                    onChange={e => setForm({ ...form, smtpHost: e.target.value })}
                    required
                    placeholder="smtp.gmail.com"
                    className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                  />
                </div>
                <div>
                  <label htmlFor="smtp-port" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Port *</label>
                  <input
                    id="smtp-port"
                    type="number"
                    value={form.smtpPort}
                    onChange={e => setForm({ ...form, smtpPort: parseInt(e.target.value) })}
                    required
                    className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                  />
                </div>
              </div>
              <div>
                <label htmlFor="smtp-username" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Username *</label>
                <input
                  id="smtp-username"
                  type="text"
                  value={form.username}
                  onChange={e => setForm({ ...form, username: e.target.value })}
                  required
                  className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                />
              </div>
              <div>
                <label htmlFor="smtp-password" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Password *</label>
                <input
                  id="smtp-password"
                  type="password"
                  value={form.password}
                  onChange={e => setForm({ ...form, password: e.target.value })}
                  required
                  className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                />
              </div>
              <div>
                <label htmlFor="smtp-from-address" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">From Address *</label>
                <input
                  id="smtp-from-address"
                  type="email"
                  value={form.fromAddress}
                  onChange={e => setForm({ ...form, fromAddress: e.target.value })}
                  required
                  className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                />
              </div>
              <div>
                <label htmlFor="smtp-to-addresses" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">To Addresses (comma-separated) *</label>
                <input
                  id="smtp-to-addresses"
                  type="text"
                  value={form.toAddresses}
                  onChange={e => setForm({ ...form, toAddresses: e.target.value })}
                  required
                  placeholder="admin@example.com, ops@example.com"
                  className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                />
              </div>
            </>
          )}

          {/* Webhook Fields */}
          {channelType === 'webhook' && (
            <>
              <div>
                <label htmlFor="webhook-url" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Webhook URL *</label>
                <input
                  id="webhook-url"
                  type="url"
                  value={form.url}
                  onChange={e => setForm({ ...form, url: e.target.value })}
                  required
                  placeholder="https://hooks.example.com/alerts"
                  className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                />
              </div>
              <div>
                <label htmlFor="webhook-method" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Method</label>
                <select
                  id="webhook-method"
                  value={form.method}
                  onChange={e => setForm({ ...form, method: e.target.value })}
                  className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                >
                  <option value="POST">POST</option>
                  <option value="PUT">PUT</option>
                </select>
              </div>
              <div>
                <label htmlFor="webhook-secret" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">Secret (optional, for HMAC signature)</label>
                <input
                  id="webhook-secret"
                  type="text"
                  value={form.secret}
                  onChange={e => setForm({ ...form, secret: e.target.value })}
                  placeholder="webhook-secret-key"
                  className="w-full px-3 py-2 bg-[var(--bg-hover)] border border-[var(--border-subtle)] rounded-xl text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]"
                />
              </div>
            </>
          )}

          <div className="flex items-center gap-2">
            <input
              type="checkbox"
              id="channelIsActive"
              checked={form.isActive}
              onChange={e => setForm({ ...form, isActive: e.target.checked })}
              className="rounded-xl"
            />
            <label htmlFor="channelIsActive" className="text-sm text-[var(--text-secondary)]">Active</label>
          </div>

          <div className="flex gap-3 pt-4">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 px-4 py-2 bg-[var(--bg-hover)] text-[var(--text-primary)] rounded-xl font-medium"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving || !form.name || !hasAdminToken}
              title={!hasAdminToken ? 'Set admin token (above) to take action.' : undefined}
              className="flex-1 px-4 py-2 bg-[var(--accent-blue)] text-[var(--text-primary)] rounded-xl font-medium disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {saving ? 'Saving...' : channel ? 'Update' : 'Create'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
