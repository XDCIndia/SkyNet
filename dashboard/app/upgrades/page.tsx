'use client';

import { useState, useEffect, useCallback } from 'react';
import {
  Rocket,
  Plus,
  Calendar,
  Server,
  CheckCircle2,
  Clock,
  AlertCircle,
  X,
  ChevronDown,
  ChevronUp,
  Trash2,
  RotateCcw,
  Download,
  Bell,
} from 'lucide-react';
import UpgradeProgressPanel from './components/UpgradeProgressPanel';
import { fetchWithAdminAuth, MissingAdminTokenError, getAdminToken, setAdminToken } from '@/lib/admin-token';

interface UpgradePlan {
  id: number;
  name: string;
  target_version: string;
  strategy: 'rolling' | 'canary' | 'blue-green';
  node_ids: string[];
  status: 'planned' | 'in_progress' | 'paused' | 'completed' | 'failed' | 'cancelled';
  scheduled_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  notes: string | null;
  created_at: string;
  node_details?: { id: string; name: string; role: string }[];
}

interface SkyNetNode {
  id: string;
  name: string;
  role: string;
  client_version?: string;
  status?: string;
}

interface VersionDrift {
  latest: string | null;
  latestNormalized: string | null;
  outdatedCount: number;
  totalCount: number;
  nodes: { nodeId: string; name: string; currentVersion: string | null; needsUpgrade: boolean }[];
}

const THEME = {
  bg: 'var(--bg-body)',
  card: 'var(--bg-card)',
  cardHover: 'var(--bg-card-hover)',
  border: 'var(--border-subtle)',
  textPrimary: 'var(--text-primary)',
  textSecondary: 'var(--text-secondary)',
  textMuted: 'var(--text-muted)',
  accent: 'var(--accent-blue)',
  planned: 'var(--text-muted)',
  in_progress: 'var(--accent-blue)',
  completed: 'var(--success)',
  failed: 'var(--critical)',
};

function GlassCard({ children, style = {}, className = '' }: any) {
  return (
    <div
      className={className}
      style={{
        background: THEME.card,
        border: `1px solid ${THEME.border}`,
        borderRadius: 16,
        boxShadow: '0 4px 24px rgba(0,0,0,0.25)',
        ...style,
      }}
    >
      {children}
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  const color =
    status === 'completed' ? THEME.completed :
    status === 'in_progress' ? THEME.in_progress :
    status === 'failed' ? THEME.failed :
    status === 'paused' ? '#F59E0B' :
    status === 'cancelled' ? '#64748B' :
    THEME.planned;
  const label = status.replace('_', ' ');
  return (
    <span
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '4px 10px',
        borderRadius: 999,
        background: `${color}15`,
        color,
        fontSize: 12,
        fontWeight: 600,
        textTransform: 'capitalize',
        border: `1px solid ${color}25`,
      }}
    >
      <span style={{ width: 6, height: 6, borderRadius: '50%', background: color, boxShadow: `0 0 6px ${color}` }} />
      {label}
    </span>
  );
}

function StrategyBadge({ strategy }: { strategy: string }) {
  const colors: Record<string, string> = {
    rolling: '#8B5CF6',
    canary: '#F59E0B',
    'blue-green': '#06B6D4',
  };
  const color = colors[strategy] || THEME.textMuted;
  return (
    <span
      style={{
        padding: '3px 8px',
        borderRadius: 6,
        background: `${color}15`,
        color,
        fontSize: 11,
        fontWeight: 700,
        textTransform: 'uppercase',
        letterSpacing: 0.5,
      }}
    >
      {strategy}
    </span>
  );
}

function formatDate(ts: string | null) {
  if (!ts) return 'Not scheduled';
  const d = new Date(ts);
  return d.toLocaleString();
}

function timeAgo(ts: string | null) {
  if (!ts) return '';
  const diff = Date.now() - new Date(ts).getTime();
  const s = Math.floor(diff / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  const d = Math.floor(h / 24);
  if (d > 0) return `${d}d ago`;
  if (h > 0) return `${h}h ago`;
  if (m > 0) return `${m}m ago`;
  return `${s}s ago`;
}

export default function UpgradesPage() {
  const [plans, setPlans] = useState<UpgradePlan[]>([]);
  const [nodes, setNodes] = useState<SkyNetNode[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [expandedPlan, setExpandedPlan] = useState<number | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [form, setForm] = useState({
    name: '',
    targetVersion: '',
    strategy: 'rolling',
    nodeIds: [] as string[],
    scheduledAt: '',
    notes: '',
  });
  const [drift, setDrift] = useState<VersionDrift | null>(null);
  const [driftLoading, setDriftLoading] = useState(false);
  const [notifications, setNotifications] = useState<{ id: number; title: string; message: string; type: string; createdAt: string }[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [showNotifications, setShowNotifications] = useState(false);
  const [adminTokenInput, setAdminTokenInput] = useState('');
  const [hasAdminToken, setHasAdminToken] = useState(false);

  useEffect(() => {
    setHasAdminToken(Boolean(getAdminToken()));
  }, []);

  // Read-only calls: send the stored admin token if present (same #184
  // credential the rest of the dashboard uses), otherwise let the request
  // go out unauthenticated — these routes 401 either way with no token, and
  // that failure is caught below and logged rather than surfaced as a
  // blocking page error.
  const authHeader = useCallback((): HeadersInit => {
    const token = getAdminToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  }, []);

  const fetchNotifications = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/notifications/inbox?status=unread&limit=10', {
        headers: authHeader(),
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setNotifications(data.notifications || []);
      setUnreadCount(data.unreadCount || 0);
    } catch (e) {
      console.error('Failed to fetch notifications:', e);
    }
  }, [authHeader]);

  const markNotificationRead = async (id: number) => {
    try {
      const res = await fetchWithAdminAuth('/api/v1/notifications/inbox', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await fetchNotifications();
    } catch (e) {
      if (e instanceof MissingAdminTokenError) {
        setError('Admin token required — enter it above to manage notifications.');
        return;
      }
      console.error('Failed to mark notification read:', e);
    }
  };

  const markAllRead = async () => {
    try {
      const res = await fetchWithAdminAuth('/api/v1/notifications/inbox', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ markAll: true }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await fetchNotifications();
    } catch (e) {
      if (e instanceof MissingAdminTokenError) {
        setError('Admin token required — enter it above to manage notifications.');
        return;
      }
      console.error('Failed to mark all read:', e);
    }
  };

  const fetchDrift = useCallback(async () => {
    try {
      setDriftLoading(true);
      const res = await fetch('/api/v1/upgrade-plans/review', {
        headers: authHeader(),
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setDrift(data);
    } catch (e) {
      console.error('Failed to fetch version drift:', e);
    } finally {
      setDriftLoading(false);
    }
  }, [authHeader]);

  const fetchPlans = useCallback(async () => {
    try {
      setError(null);
      const res = await fetch('/api/v1/upgrade-plans', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setPlans(data.plans || []);
    } catch (e: any) {
      setError(e.message);
    }
  }, []);

  const fetchNodes = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/fleet/nodes', {
        headers: authHeader(),
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setNodes(data.nodes || []);
    } catch (e) {
      console.error('Failed to fetch nodes:', e);
    }
  }, [authHeader]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    await Promise.all([fetchPlans(), fetchNodes(), fetchDrift(), fetchNotifications()]);
    setLoading(false);
  }, [fetchPlans, fetchNodes, fetchDrift, fetchNotifications]);

  useEffect(() => {
    loadAll();
    const interval = setInterval(() => {
      fetchPlans();
      fetchNotifications();
    }, 10000);
    return () => clearInterval(interval);
  }, [loadAll, fetchPlans, fetchNotifications]);

  const createPlan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.name || !form.targetVersion || form.nodeIds.length === 0) return;
    setSubmitting(true);
    try {
      const res = await fetchWithAdminAuth('/api/v1/upgrade-plans', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: form.name,
          targetVersion: form.targetVersion,
          strategy: form.strategy,
          nodeIds: form.nodeIds,
          scheduledAt: form.scheduledAt || undefined,
          notes: form.notes || undefined,
        }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await fetchPlans();
      setShowForm(false);
      setForm({ name: '', targetVersion: '', strategy: 'rolling', nodeIds: [], scheduledAt: '', notes: '' });
    } catch (e: any) {
      setError(e.message);
    } finally {
      setSubmitting(false);
    }
  };

  const toggleNode = (id: string) => {
    setForm((f) => ({
      ...f,
      nodeIds: f.nodeIds.includes(id) ? f.nodeIds.filter((x) => x !== id) : [...f.nodeIds, id],
    }));
  };

  const deletePlan = async (id: number) => {
    if (!confirm('Delete this upgrade plan?')) return;
    try {
      const res = await fetchWithAdminAuth(`/api/v1/upgrade-plans?id=${id}`, { method: 'DELETE' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await fetchPlans();
    } catch (e: any) {
      setError(e.message);
    }
  };

  const stats = {
    total: plans.length,
    planned: plans.filter((p) => p.status === 'planned').length,
    inProgress: plans.filter((p) => p.status === 'in_progress').length,
    paused: plans.filter((p) => p.status === 'paused').length,
    completed: plans.filter((p) => p.status === 'completed').length,
    failed: plans.filter((p) => p.status === 'failed').length,
    cancelled: plans.filter((p) => p.status === 'cancelled').length,
  };

  if (loading) {
    return (
      <div style={{ padding: '28px 32px', maxWidth: 1200, margin: '0 auto', color: THEME.textSecondary, textAlign: 'center' }}>
        Loading upgrade plans...
      </div>
    );
  }

  return (
    <div style={{ padding: '28px 32px', maxWidth: 1200, margin: '0 auto' }}>
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, marginBottom: 28 }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 8 }}>
            <Rocket className="w-7 h-7" style={{ color: THEME.accent }} />
            <h1 style={{ fontSize: 30, fontWeight: 800, color: THEME.textPrimary, margin: 0, letterSpacing: -0.5 }}>Upgrade Planner</h1>
          </div>
          <p style={{ fontSize: 14, color: THEME.textSecondary, margin: 0 }}>Plan, schedule, and track software rollouts across the fleet.</p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <input
            type="password"
            placeholder={hasAdminToken ? 'Admin token set' : 'Admin token'}
            value={adminTokenInput}
            onChange={(e) => setAdminTokenInput(e.target.value)}
            onBlur={() => {
              if (adminTokenInput) {
                setAdminToken(adminTokenInput);
                setHasAdminToken(true);
                setAdminTokenInput('');
                loadAll();
              }
            }}
            title="Paste an API_KEYS token to enable node/notification reads and plan writes (stored in sessionStorage only)"
            style={{
              width: 140,
              background: 'var(--bg-input)',
              border: `1px solid ${THEME.border}`,
              color: THEME.textPrimary,
              padding: '8px 12px',
              borderRadius: 10,
              fontSize: 13,
              outline: 'none',
            }}
          />
          <button
            onClick={() => setShowNotifications((s) => !s)}
            style={{
              position: 'relative',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 40,
              height: 40,
              borderRadius: 10,
              background: 'var(--bg-hover)',
              border: `1px solid ${THEME.border}`,
              color: THEME.textSecondary,
              cursor: 'pointer',
            }}
          >
            <Bell className="w-5 h-5" />
            {unreadCount > 0 && (
              <span
                style={{
                  position: 'absolute',
                  top: -6,
                  right: -6,
                  minWidth: 18,
                  height: 18,
                  padding: '0 5px',
                  borderRadius: 9,
                  background: THEME.failed,
                  color: 'white',
                  fontSize: 10,
                  fontWeight: 700,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                {unreadCount}
              </span>
            )}
          </button>
          <button
            onClick={() => setShowForm((s) => !s)}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '10px 16px',
              borderRadius: 10,
              background: THEME.accent,
              color: 'white',
              border: 'none',
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            {showForm ? <X className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
            {showForm ? 'Cancel' : 'New Plan'}
          </button>
        </div>
      </div>

      {/* Notifications dropdown */}
      {showNotifications && (
        <GlassCard style={{ padding: 14, marginBottom: 20, maxWidth: 420, marginLeft: 'auto' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 10 }}>
            <span style={{ fontSize: 14, fontWeight: 700, color: THEME.textPrimary }}>Notifications</span>
            {unreadCount > 0 && (
              <button
                onClick={markAllRead}
                style={{
                  fontSize: 11,
                  color: THEME.accent,
                  background: 'transparent',
                  border: 'none',
                  cursor: 'pointer',
                }}
              >
                Mark all read
              </button>
            )}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 300, overflow: 'auto' }}>
            {notifications.length === 0 && (
              <div style={{ color: THEME.textMuted, fontSize: 13, textAlign: 'center', padding: 16 }}>No new notifications</div>
            )}
            {notifications.map((n) => (
              <button
                key={n.id}
                onClick={() => markNotificationRead(n.id)}
                style={{
                  width: '100%',
                  textAlign: 'left',
                  padding: 10,
                  borderRadius: 8,
                  background: 'rgba(255,255,255,0.03)',
                  border: `1px solid ${THEME.border}`,
                  cursor: 'pointer',
                }}
              >
                <div style={{ fontSize: 12, fontWeight: 600, color: THEME.textPrimary, marginBottom: 2 }}>{n.title}</div>
                <div style={{ fontSize: 11, color: THEME.textSecondary, lineHeight: 1.4 }}>{n.message}</div>
                <div style={{ fontSize: 10, color: THEME.textMuted, marginTop: 4 }}>{timeAgo(n.createdAt)}</div>
              </button>
            ))}
          </div>
        </GlassCard>
      )}

      {/* Stats */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 12, marginBottom: 24 }}>
        {[
          { label: 'Total', value: stats.total, color: THEME.textPrimary },
          { label: 'Planned', value: stats.planned, color: THEME.planned },
          { label: 'In Progress', value: stats.inProgress, color: THEME.in_progress },
          { label: 'Paused', value: stats.paused, color: '#F59E0B' },
          { label: 'Completed', value: stats.completed, color: THEME.completed },
          { label: 'Failed', value: stats.failed, color: THEME.failed },
          { label: 'Cancelled', value: stats.cancelled, color: '#64748B' },
        ].map((s) => (
          <GlassCard key={s.label} style={{ padding: 14, textAlign: 'center' }}>
            <div style={{ fontSize: 11, color: THEME.textSecondary, marginBottom: 4 }}>{s.label}</div>
            <div style={{ fontSize: 24, fontWeight: 800, color: s.color }}>{s.value}</div>
          </GlassCard>
        ))}
      </div>

      {/* Version Drift Banner */}
      {drift && drift.outdatedCount > 0 && (
        <GlassCard
          style={{
            padding: 14,
            marginBottom: 20,
            borderColor: `${THEME.in_progress}40`,
            background: `${THEME.in_progress}10`,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <Download className="w-5 h-5" style={{ color: THEME.in_progress }} />
              <div>
                <div style={{ fontSize: 13, fontWeight: 600, color: THEME.textPrimary }}>
                  {drift.outdatedCount} node{drift.outdatedCount !== 1 ? 's' : ''} running an older version
                </div>
                <div style={{ fontSize: 12, color: THEME.textSecondary }}>
                  Latest available: {drift.latest || 'unknown'} • Fleet: {drift.outdatedCount}/{drift.totalCount} outdated
                </div>
              </div>
            </div>
            <button
              onClick={() => {
                setForm((f) => ({
                  ...f,
                  targetVersion: drift.latestNormalized || '',
                  nodeIds: drift.nodes.filter((n) => n.needsUpgrade).map((n) => n.nodeId),
                }));
                setShowForm(true);
              }}
              style={{
                padding: '8px 14px',
                borderRadius: 8,
                background: THEME.in_progress,
                color: 'white',
                border: 'none',
                fontSize: 12,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Plan Upgrade
            </button>
          </div>
        </GlassCard>
      )}

      {error && (
        <GlassCard style={{ padding: 14, marginBottom: 20, borderColor: `${THEME.failed}40`, background: `${THEME.failed}10` }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, color: THEME.failed, fontSize: 14 }}>
            <AlertCircle className="w-4 h-4" />
            {error}
          </div>
        </GlassCard>
      )}

      {/* Create Form */}
      {showForm && (
        <GlassCard style={{ padding: 24, marginBottom: 24 }}>
          <h2 style={{ fontSize: 18, fontWeight: 700, color: THEME.textPrimary, margin: '0 0 20px' }}>Create Upgrade Plan</h2>
          <form onSubmit={createPlan} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 16 }}>
              <div>
                <label htmlFor="upgrade-plan-name" style={{ display: 'block', fontSize: 12, color: THEME.textSecondary, marginBottom: 6 }}>Plan Name *</label>
                <input
                  type="text"
                  id="upgrade-plan-name"
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="e.g. Geth 1.13.15 rollout"
                  required
                  style={{
                    width: '100%',
                    background: 'rgba(255,255,255,0.04)',
                    border: `1px solid ${THEME.border}`,
                    color: THEME.textPrimary,
                    padding: '10px 12px',
                    borderRadius: 10,
                    fontSize: 14,
                    outline: 'none',
                  }}
                />
              </div>
              <div>
                <label htmlFor="upgrade-target-version" style={{ display: 'block', fontSize: 12, color: THEME.textSecondary, marginBottom: 6 }}>Target Version *</label>
                <input
                  type="text"
                  id="upgrade-target-version"
                  value={form.targetVersion}
                  onChange={(e) => setForm({ ...form, targetVersion: e.target.value })}
                  placeholder="e.g. 1.13.15"
                  required
                  style={{
                    width: '100%',
                    background: 'rgba(255,255,255,0.04)',
                    border: `1px solid ${THEME.border}`,
                    color: THEME.textPrimary,
                    padding: '10px 12px',
                    borderRadius: 10,
                    fontSize: 14,
                    outline: 'none',
                  }}
                />
              </div>
              <div>
                <label htmlFor="upgrade-strategy" style={{ display: 'block', fontSize: 12, color: THEME.textSecondary, marginBottom: 6 }}>Strategy *</label>
                <select
                  id="upgrade-strategy"
                  value={form.strategy}
                  onChange={(e) => setForm({ ...form, strategy: e.target.value })}
                  style={{
                    width: '100%',
                    background: 'rgba(255,255,255,0.04)',
                    border: `1px solid ${THEME.border}`,
                    color: THEME.textPrimary,
                    padding: '10px 12px',
                    borderRadius: 10,
                    fontSize: 14,
                    outline: 'none',
                  }}
                >
                  <option value="rolling">Rolling (one by one)</option>
                  <option value="canary">Canary (test few first)</option>
                  <option value="blue-green">Blue-Green (parallel swap)</option>
                </select>
              </div>
              <div>
                <label htmlFor="upgrade-scheduled-at" style={{ display: 'block', fontSize: 12, color: THEME.textSecondary, marginBottom: 6 }}>Schedule</label>
                <input
                  type="datetime-local"
                  id="upgrade-scheduled-at"
                  value={form.scheduledAt}
                  onChange={(e) => setForm({ ...form, scheduledAt: e.target.value })}
                  style={{
                    width: '100%',
                    background: 'rgba(255,255,255,0.04)',
                    border: `1px solid ${THEME.border}`,
                    color: THEME.textPrimary,
                    padding: '10px 12px',
                    borderRadius: 10,
                    fontSize: 14,
                    outline: 'none',
                  }}
                />
              </div>
            </div>

            <div>
              <label style={{ display: 'block', fontSize: 12, color: THEME.textSecondary, marginBottom: 8 }}>Select Nodes * ({form.nodeIds.length} selected)</label>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(220px, 1fr))', gap: 10 }}>
                {nodes.map((n) => (
                  <label
                    key={n.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 10,
                      padding: 10,
                      borderRadius: 10,
                      background: form.nodeIds.includes(n.id) ? `${THEME.accent}15` : 'rgba(255,255,255,0.03)',
                      border: `1px solid ${form.nodeIds.includes(n.id) ? `${THEME.accent}40` : THEME.border}`,
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={form.nodeIds.includes(n.id)}
                      onChange={() => toggleNode(n.id)}
                      style={{ accentColor: THEME.accent }}
                      aria-label={`Include ${n.name} in this upgrade plan`}
                    />
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 600, color: THEME.textPrimary }}>{n.name}</div>
                      <div style={{ fontSize: 11, color: THEME.textMuted }}>
                        {n.role} • {n.client_version || 'unknown version'}
                        {drift?.nodes.find((dn) => dn.nodeId === n.id)?.needsUpgrade && (
                          <span style={{ color: THEME.failed, marginLeft: 4 }}>• outdated</span>
                        )}
                      </div>
                    </div>
                  </label>
                ))}
              </div>
            </div>

            <div>
              <label htmlFor="upgrade-notes" style={{ display: 'block', fontSize: 12, color: THEME.textSecondary, marginBottom: 6 }}>Notes</label>
              <textarea
                id="upgrade-notes"
                value={form.notes}
                onChange={(e) => setForm({ ...form, notes: e.target.value })}
                placeholder="Add context, rollback steps, contacts..."
                rows={3}
                style={{
                  width: '100%',
                  background: 'rgba(255,255,255,0.04)',
                  border: `1px solid ${THEME.border}`,
                  color: THEME.textPrimary,
                  padding: '10px 12px',
                  borderRadius: 10,
                  fontSize: 14,
                  outline: 'none',
                  resize: 'vertical',
                }}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 12 }}>
              <button
                type="button"
                onClick={() => setShowForm(false)}
                style={{
                  padding: '10px 16px',
                  borderRadius: 10,
                  background: 'transparent',
                  border: `1px solid ${THEME.border}`,
                  color: THEME.textSecondary,
                  cursor: 'pointer',
                }}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                style={{
                  padding: '10px 18px',
                  borderRadius: 10,
                  background: THEME.accent,
                  color: 'white',
                  border: 'none',
                  fontWeight: 600,
                  cursor: submitting ? 'not-allowed' : 'pointer',
                  opacity: submitting ? 0.7 : 1,
                }}
              >
                {submitting ? 'Creating...' : 'Create Plan'}
              </button>
            </div>
          </form>
        </GlassCard>
      )}

      {/* Plans List */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {plans.length === 0 && !showForm && (
          <GlassCard style={{ padding: 40, textAlign: 'center' }}>
            <Rocket className="w-12 h-12" style={{ color: THEME.textMuted, opacity: 0.4, margin: '0 auto 16px' }} />
            <div style={{ fontSize: 16, fontWeight: 600, color: THEME.textPrimary, marginBottom: 6 }}>No upgrade plans yet</div>
            <div style={{ fontSize: 13, color: THEME.textSecondary }}>Create a plan to start tracking a fleet-wide software rollout.</div>
          </GlassCard>
        )}

        {plans.map((plan) => {
          const isExpanded = expandedPlan === plan.id;
          return (
            <GlassCard key={plan.id} style={{ padding: 20 }}>
              <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 14, minWidth: 0 }}>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      width: 44,
                      height: 44,
                      borderRadius: 12,
                      background: `${THEME.accent}12`,
                      color: THEME.accent,
                      flexShrink: 0,
                    }}
                  >
                    <Rocket className="w-5 h-5" />
                  </div>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 4 }}>
                      <span style={{ fontSize: 16, fontWeight: 700, color: THEME.textPrimary }}>{plan.name}</span>
                      <StatusBadge status={plan.status} />
                      <StrategyBadge strategy={plan.strategy} />
                    </div>
                    <div style={{ fontSize: 13, color: THEME.textSecondary, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        <Server className="w-3.5 h-3.5" />
                        {(plan.node_details || []).length} node{((plan.node_details || []).length) !== 1 ? 's' : ''}
                      </span>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        Target: {plan.target_version}
                      </span>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        <Calendar className="w-3.5 h-3.5" />
                        {plan.scheduled_at ? formatDate(plan.scheduled_at) : 'Not scheduled'}
                      </span>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                        <Clock className="w-3.5 h-3.5" />
                        Created {timeAgo(plan.created_at)}
                      </span>
                    </div>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    onClick={() => setExpandedPlan(isExpanded ? null : plan.id)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 4,
                      padding: '6px 10px',
                      borderRadius: 8,
                      background: 'var(--bg-hover)',
                      color: THEME.textSecondary,
                      border: `1px solid ${THEME.border}`,
                      cursor: 'pointer',
                      fontSize: 12,
                      fontWeight: 600,
                    }}
                  >
                    {isExpanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                    {isExpanded ? 'Hide' : 'Details'}
                  </button>
                  <button
                    onClick={() => deletePlan(plan.id)}
                    title="Delete"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      width: 30,
                      height: 30,
                      borderRadius: 8,
                      background: `${THEME.failed}10`,
                      color: THEME.failed,
                      border: `1px solid ${THEME.failed}25`,
                      cursor: 'pointer',
                    }}
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>

              {isExpanded && (
                <div style={{ marginTop: 16, paddingTop: 16, borderTop: `1px solid ${THEME.border}` }}>
                  <UpgradeProgressPanel
                    planId={plan.id}
                    planStatus={plan.status}
                    planStrategy={plan.strategy}
                    authHeader={authHeader()}
                    onPlanUpdated={fetchPlans}
                  />

                  <div style={{ marginTop: 16 }}>
                    <div style={{ fontSize: 13, color: THEME.textSecondary, marginBottom: 10 }}>Affected nodes:</div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 16 }}>
                      {(plan.node_details || []).map((n) => (
                        <span
                          key={n.id}
                          style={{
                            padding: '4px 10px',
                            borderRadius: 8,
                            background: 'rgba(255,255,255,0.04)',
                            color: THEME.textPrimary,
                            fontSize: 12,
                            border: `1px solid ${THEME.border}`,
                          }}
                        >
                          {n.name} <span style={{ color: THEME.textMuted }}>({n.role})</span>
                        </span>
                      ))}
                    </div>
                  </div>

                  {plan.notes && (
                    <div>
                      <div style={{ fontSize: 13, color: THEME.textSecondary, marginBottom: 6 }}>Notes:</div>
                      <div style={{ fontSize: 13, color: THEME.textPrimary, whiteSpace: 'pre-wrap', lineHeight: 1.5 }}>{plan.notes}</div>
                    </div>
                  )}
                </div>
              )}
            </GlassCard>
          );
        })}
      </div>
    </div>
  );
}

