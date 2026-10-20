'use client';

import { useEffect, useState, useCallback } from 'react';
import { useI18n } from '@/components/I18nProvider';
import { Bell, RefreshCw } from 'lucide-react';
import DashboardLayout from '@/components/DashboardLayout';
import { Toast, useToast } from '@/components/ui/Toast';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog';
import {
  fetchWithAdminAuth,
  getAdminToken,
  setAdminToken,
  clearAdminToken,
  MissingAdminTokenError,
} from '@/lib/admin-token';
import { explainError } from '@/lib/error-dictionary';
import { ICON_CARD } from '@/lib/design-tokens';
import type {
  AlertRule,
  AlertChannel,
  AlertHistory,
  ActiveAlert,
  ContractWatch,
  WebhookDelivery,
} from './constants';
import { DiagnosisPanel } from './components/shared';
import { ActiveAlertsTab } from './components/ActiveAlertsTab';
import { RulesTab } from './components/RulesTab';
import { ChannelsTab } from './components/ChannelsTab';
import { TemplateModal } from './components/TemplateModal';
import { HistoryTab } from './components/HistoryTab';
import { DeliveriesTab } from './components/DeliveriesTab';
import { WatchesTab } from './components/WatchesTab';
import { WatchModal } from './components/WatchModal';
import { RuleModal } from './components/RuleModal';
import { ChannelModal } from './components/ChannelModal';

export default function AlertsPage() {
  const { t: tr } = useI18n();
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

  const [templateChannel, setTemplateChannel] = useState<AlertChannel | null>(null);

  // #1165 -- clear an auto-paused channel's failure state.
  const handleResumeChannel = useCallback(async (channelId: string) => {
    try {
      const res = await fetchWithAdminAuth(`/api/v1/alerts/channels/${channelId}/resume`, { method: 'POST' });
      if (res.ok) {
        setChannels(prev => prev.map(c => c.id === channelId
          ? { ...c, pausedAt: null, consecutiveFailures: 0, lastError: null }
          : c));
      }
    } catch (err) {
      console.error('Error resuming channel:', err);
    }
  }, []);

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
              <h1 className="text-base font-medium text-[var(--text-primary)]">{tr('alerts.title')}</h1>
              <p className="text-sm text-[var(--text-tertiary)]">{tr('alerts.subtitle')}</p>
            </div>
          </div>

          <button
            onClick={() => fetchData()}
            className="p-2 min-w-[44px] min-h-[44px] flex items-center justify-center hover:bg-[var(--bg-hover)] rounded-xl transition-colors"
            aria-label={tr('alerts.refreshLabel')}
          >
            <RefreshCw className={`w-5 h-5 text-[var(--text-tertiary)] ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          </button>
        </div>

        {/* Admin token panel (#184) — required for save/update/delete on channels */}
        <div className="flex items-center justify-between gap-3 px-3 py-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--raised)] text-sm">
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
                className="px-2 py-1 text-xs rounded-xl border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] text-[var(--text-tertiary)]"
              >
                Clear
              </button>
            )}
            <button
              onClick={() => setShowTokenInput(s => !s)}
              className="px-2 py-1 text-xs rounded-xl border border-[var(--border-subtle)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)]"
            >
              {showTokenInput ? 'Cancel' : hasAdminToken ? 'Update' : 'Set token'}
            </button>
          </div>
        </div>
        {showTokenInput && (
          <div className="flex items-center gap-2 px-3 py-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-card)]">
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
              className="px-3 py-1 text-xs rounded-xl bg-[var(--accent-blue)] text-[var(--bg-card)] font-medium"
            >
              Save
            </button>
          </div>
        )}

        {/* Tabs */}
        <div className="flex items-center gap-1 bg-[var(--bg-hover)] p-1 rounded-xl w-fit" role="tablist" aria-label={tr('alerts.tabsLabel')}>
          {[
            { id: 'active', label: tr('alerts.tab.active'), count: activeAlertCount },
            { id: 'rules', label: tr('alerts.tab.rules'), count: rules.length },
            { id: 'channels', label: tr('alerts.tab.channels'), count: channels.length },
            { id: 'history', label: tr('alerts.tab.history'), count: historyTotal },
            { id: 'deliveries', label: tr('alerts.tab.deliveries'), count: deliveries.length },
            { id: 'watches', label: tr('alerts.tab.watches'), count: watches.length },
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

        {activeTab === 'active' && (
          <ActiveAlertsTab
            activeAlerts={activeAlerts}
            activeAlertCount={activeAlertCount}
            loading={loading}
            activeAlertsError={activeAlertsError}
            onRefresh={() => fetchData(historyOffset)}
            onAcknowledge={handleAcknowledge}
            onResolve={handleResolve}
            onDiagnose={(nodeId, nodeName, alertTitle) => setDiagnosisTarget({ nodeId, nodeName, alertTitle })}
            onCreateRule={() => setActiveTab('rules')}
          />
        )}

        {activeTab === 'rules' && (
          <RulesTab
            rules={rules}
            onAddRule={() => { setEditingRule(null); setShowRuleModal(true); }}
            onEditRule={(rule) => { setEditingRule(rule); setShowRuleModal(true); }}
            onDeleteRule={handleDeleteRule}
          />
        )}

        {activeTab === 'channels' && (
          <ChannelsTab
            channels={channels}
            hasAdminToken={hasAdminToken}
            testResults={testResults}
            onAddChannel={() => { setEditingChannel(null); setShowChannelModal(true); }}
            onEditChannel={(channel) => { setEditingChannel(channel); setShowChannelModal(true); }}
            onDeleteChannel={handleDeleteChannel}
            onTestChannel={handleTestChannel}
            onResumeChannel={handleResumeChannel}
            onEditTemplate={setTemplateChannel}
          />
        )}

        {activeTab === 'history' && (
          <HistoryTab
            history={history}
            historyTotal={historyTotal}
            historyOffset={historyOffset}
            historyPageSize={HISTORY_PAGE_SIZE}
            historyView={historyView}
            onHistoryViewChange={setHistoryView}
            expandedHistory={expandedHistory}
            onToggleExpand={toggleHistoryExpand}
            onDiagnose={(nodeId, nodeName, alertTitle) => setDiagnosisTarget({ nodeId, nodeName, alertTitle })}
            onViewRules={() => setActiveTab('rules')}
            onPageChange={(newOffset) => {
              setHistoryOffset(newOffset);
              fetchData(newOffset);
            }}
          />
        )}

        {activeTab === 'deliveries' && (
          <DeliveriesTab
            deliveries={deliveries}
            hasAdminToken={hasAdminToken}
            replayStates={replayStates}
            onReplay={handleReplayDelivery}
          />
        )}

        {activeTab === 'watches' && (
          <WatchesTab
            watches={watches}
            onNewWatch={() => setShowWatchModal(true)}
            onToggleWatch={handleToggleWatch}
            onDeleteWatch={handleDeleteWatch}
          />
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

      {templateChannel && (
        <TemplateModal channel={templateChannel} onClose={() => setTemplateChannel(null)} />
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
