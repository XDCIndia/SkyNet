'use client';

/**
 * Blast broadcast admin console (EPIC #499).
 *
 * Compose a foundation→operator network-wide broadcast, preview the dry-run
 * audience ("will reach N nodes on M channels"), dispatch it, and watch
 * per-node delivery (sent/failed/acked) with a resend-failed button.
 *
 * Auth: the same sessionStorage admin token as the alerts page
 * (lib/admin-token). When the server enforces BLAST_SIGNING_SECRET the
 * compose form is rejected with 401 — signed blasts must then be sent via
 * the API (see docs/BLAST-BROADCASTS.md).
 */

import { useCallback, useEffect, useState } from 'react';
import {
  Megaphone,
  RefreshCw,
  Send,
  ChevronDown,
  ChevronUp,
  Loader2,
} from 'lucide-react';
import DashboardLayout from '@/components/DashboardLayout';
import { Toast, useToast } from '@/components/ui/Toast';
import {
  fetchWithAdminAuth,
  getAdminToken,
  setAdminToken,
  clearAdminToken,
  MissingAdminTokenError,
} from '@/lib/admin-token';

interface Audience {
  nodes: number;
  channels: number;
  deliveries: number;
}

interface BroadcastRow {
  id: number;
  title: string;
  body: string;
  severity: 'info' | 'warning' | 'critical';
  link: string | null;
  starts_at: string;
  ends_at: string | null;
  created_at: string;
  sent_at: string | null;
  pending: string;
  sent: string;
  failed: string;
  acked: string;
}

interface DeliveryRow {
  id: number;
  node_id: string;
  node_name: string | null;
  channel_type: string;
  status: 'pending' | 'sent' | 'failed' | 'acked';
  attempts: number;
  last_error: string | null;
  updated_at: string;
}

const SEVERITY_STYLE: Record<BroadcastRow['severity'], { color: string; label: string }> = {
  critical: { color: 'var(--critical)', label: 'Critical' },
  warning: { color: 'var(--warning)', label: 'Warning' },
  info: { color: 'var(--accent-blue)', label: 'Notice' },
};

const STATUS_STYLE: Record<DeliveryRow['status'], string> = {
  sent: 'var(--success)',
  failed: 'var(--critical)',
  pending: 'var(--text-tertiary)',
  acked: 'var(--accent-blue)',
};

export default function BroadcastsAdminPage() {
  const { toast, showToast, clearToast } = useToast();

  // Admin token (same pattern as /alerts, #184)
  const [hasAdminToken, setHasAdminToken] = useState(false);
  const [showTokenInput, setShowTokenInput] = useState(false);
  const [tokenDraft, setTokenDraft] = useState('');

  // Compose form
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [severity, setSeverity] = useState<BroadcastRow['severity']>('info');
  const [link, setLink] = useState('');
  const [sending, setSending] = useState(false);

  // Audience + delivery dashboard
  const [audience, setAudience] = useState<Audience | null>(null);
  const [broadcasts, setBroadcasts] = useState<BroadcastRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [deliveries, setDeliveries] = useState<Record<number, DeliveryRow[]>>({});
  const [resendingId, setResendingId] = useState<number | null>(null);

  useEffect(() => {
    setHasAdminToken(!!getAdminToken());
  }, []);

  const handleAuthError = useCallback((err: unknown) => {
    if (err instanceof MissingAdminTokenError) {
      showToast('Set the admin token first', 'error');
      return true;
    }
    return false;
  }, [showToast]);

  const loadAudience = useCallback(async () => {
    try {
      const res = await fetchWithAdminAuth('/api/v2/admin/broadcasts/audience');
      const json = await res.json();
      if (res.ok && json?.success) setAudience(json.data);
    } catch (err) {
      handleAuthError(err);
    }
  }, [handleAuthError]);

  const loadBroadcasts = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetchWithAdminAuth('/api/v2/admin/broadcasts');
      const json = await res.json();
      if (res.ok && json?.success) setBroadcasts(json.data);
    } catch (err) {
      handleAuthError(err);
    } finally {
      setLoading(false);
    }
  }, [handleAuthError]);

  const loadDeliveries = useCallback(async (id: number) => {
    try {
      const res = await fetchWithAdminAuth(`/api/v2/admin/broadcasts/${id}/deliveries`);
      const json = await res.json();
      if (res.ok && json?.success) {
        setDeliveries((prev) => ({ ...prev, [id]: json.data.deliveries }));
      }
    } catch (err) {
      handleAuthError(err);
    }
  }, [handleAuthError]);

  useEffect(() => {
    if (!hasAdminToken) return;
    loadAudience();
    loadBroadcasts();
    const timer = setInterval(loadBroadcasts, 30_000);
    return () => clearInterval(timer);
  }, [hasAdminToken, loadAudience, loadBroadcasts]);

  async function dispatch() {
    setSending(true);
    try {
      const res = await fetchWithAdminAuth('/api/v2/admin/broadcasts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: title.trim(),
          body: body.trim(),
          severity,
          ...(link.trim() ? { link: link.trim() } : {}),
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        showToast(json?.error ?? `Dispatch failed (${res.status})`, 'error');
        return;
      }
      const d = json.data.delivery;
      showToast(
        `Broadcast dispatched — ${d.sent} sent, ${d.failed} failed, ${d.silenced} silenced`,
        d.failed > 0 ? 'error' : 'success'
      );
      setTitle('');
      setBody('');
      setLink('');
      setSeverity('info');
      loadBroadcasts();
    } catch (err) {
      if (!handleAuthError(err)) showToast('Dispatch failed', 'error');
    } finally {
      setSending(false);
    }
  }

  async function resendFailed(id: number) {
    setResendingId(id);
    try {
      const res = await fetchWithAdminAuth(`/api/v2/admin/broadcasts/${id}/resend`, {
        method: 'POST',
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        showToast(json?.error ?? `Resend failed (${res.status})`, 'error');
        return;
      }
      showToast(`Resent ${json.data.sent}/${json.data.deliveries} failed deliveries`, 'success');
      await loadDeliveries(id);
      loadBroadcasts();
    } catch (err) {
      if (!handleAuthError(err)) showToast('Resend failed', 'error');
    } finally {
      setResendingId(null);
    }
  }

  function toggleExpanded(id: number) {
    if (expandedId === id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(id);
    if (!deliveries[id]) loadDeliveries(id);
  }

  const canSend = hasAdminToken && title.trim().length > 0 && body.trim().length > 0 && !sending;

  return (
    <DashboardLayout>
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <h1 className="text-xl font-semibold text-[var(--text-primary)] flex items-center gap-2">
            <Megaphone className="w-5 h-5" aria-hidden="true" />
            Network Broadcasts
          </h1>
          <button
            onClick={loadBroadcasts}
            aria-label="Refresh broadcasts"
            className="p-2 rounded-xl hover:bg-[var(--bg-hover)]"
          >
            <RefreshCw className={`w-5 h-5 text-[var(--text-tertiary)] ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          </button>
        </div>

        {/* Admin token panel (#184 pattern) */}
        <div className="flex items-center justify-between gap-3 px-3 py-2 rounded-xl border border-[var(--border-default)] bg-[var(--bg-elevated)] text-sm">
          <div className="flex items-center gap-2 text-[var(--text-secondary)]">
            <span className={`inline-block w-2 h-2 rounded-full ${hasAdminToken ? 'bg-[var(--success)]' : 'bg-[var(--text-tertiary)]'}`} />
            <span>
              Admin token:&nbsp;
              <span className="font-mono text-[var(--text-primary)]">
                {hasAdminToken ? 'set (this session)' : 'not set — required to compose and view deliveries'}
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
              onClick={() => setShowTokenInput((s) => !s)}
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
              onChange={(e) => setTokenDraft(e.target.value)}
              onKeyDown={(e) => {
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

        {/* Compose form */}
        <section className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-card)] p-4 space-y-3">
          <h2 className="text-sm font-medium text-[var(--text-primary)]">Compose blast</h2>
          <input
            type="text"
            aria-label="Broadcast title"
            placeholder="Title — e.g. Upgrade to XDC v2.6.8 before epoch N"
            maxLength={200}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            className="w-full px-3 py-2 rounded-xl border border-[var(--border-default)] bg-[var(--bg-base)] text-sm text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)]"
          />
          <textarea
            aria-label="Broadcast body"
            placeholder="Body — what operators must do, and by when"
            maxLength={4000}
            rows={4}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            className="w-full px-3 py-2 rounded-xl border border-[var(--border-default)] bg-[var(--bg-base)] text-sm text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)]"
          />
          <div className="flex flex-wrap items-center gap-3">
            <label className="text-sm text-[var(--text-secondary)] flex items-center gap-2">
              Severity
              <select
                aria-label="Broadcast severity"
                value={severity}
                onChange={(e) => setSeverity(e.target.value as BroadcastRow['severity'])}
                className="px-2 py-1 rounded-xl border border-[var(--border-default)] bg-[var(--bg-base)] text-sm text-[var(--text-primary)]"
              >
                <option value="info">info</option>
                <option value="warning">warning</option>
                <option value="critical">critical</option>
              </select>
            </label>
            <input
              type="url"
              aria-label="Details link (optional)"
              placeholder="Details link (optional)"
              value={link}
              onChange={(e) => setLink(e.target.value)}
              className="flex-1 min-w-[200px] px-3 py-1 rounded-xl border border-[var(--border-default)] bg-[var(--bg-base)] text-sm text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)]"
            />
            <button
              onClick={dispatch}
              disabled={!canSend}
              className="flex items-center gap-2 px-4 py-2 rounded-xl bg-[var(--accent)] text-[var(--bg-base)] text-sm font-medium disabled:opacity-50"
            >
              {sending ? <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> : <Send className="w-4 h-4" aria-hidden="true" />}
              Blast to all operators
            </button>
          </div>
          <p className="text-xs text-[var(--text-tertiary)]">
            {audience
              ? `Will reach ${audience.nodes} nodes on ${audience.channels} channels (${audience.deliveries} deliveries).`
              : 'Audience unknown — set the admin token to preview reach.'}
            {severity === 'critical'
              ? ' Critical blasts bypass operator silences.'
              : ' Operators who silenced the broadcast category are skipped.'}
          </p>
        </section>

        {/* Delivery dashboard */}
        <section className="space-y-2">
          <h2 className="text-sm font-medium text-[var(--text-primary)]">Delivery dashboard</h2>
          {broadcasts.length === 0 && (
            <p className="text-sm text-[var(--text-tertiary)]">
              {hasAdminToken ? 'No broadcasts yet.' : 'Set the admin token to load broadcasts.'}
            </p>
          )}
          {broadcasts.map((b) => {
            const style = SEVERITY_STYLE[b.severity] ?? SEVERITY_STYLE.info;
            const failed = Number(b.failed);
            const expanded = expandedId === b.id;
            return (
              <div
                key={b.id}
                className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-card)]"
                style={{ borderLeftWidth: '4px', borderLeftColor: style.color }}
              >
                <div className="flex items-center gap-3 px-4 py-3">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-[var(--text-primary)] truncate">
                      <span className="mr-2 uppercase text-xs" style={{ color: style.color }}>
                        {style.label}
                      </span>
                      {b.title}
                    </p>
                    <p className="text-xs text-[var(--text-tertiary)]">
                      #{b.id} · created {new Date(b.created_at).toLocaleString()}
                      {b.sent_at ? ` · dispatched ${new Date(b.sent_at).toLocaleString()}` : ' · banner only'}
                    </p>
                  </div>
                  <div className="flex items-center gap-3 text-xs font-mono">
                    <span className="text-[var(--success)]" title="sent">{b.sent}✓</span>
                    <span className="text-[var(--critical)]" title="failed">{b.failed}✗</span>
                    <span className="text-[var(--text-tertiary)]" title="pending">{b.pending}…</span>
                  </div>
                  {failed > 0 && (
                    <button
                      onClick={() => resendFailed(b.id)}
                      disabled={resendingId === b.id}
                      className="px-2 py-1 text-xs rounded-xl border border-[var(--border-default)] hover:bg-[var(--bg-hover)] text-[var(--text-primary)] disabled:opacity-50"
                    >
                      {resendingId === b.id ? 'Resending…' : 'Resend failed'}
                    </button>
                  )}
                  <button
                    onClick={() => toggleExpanded(b.id)}
                    aria-label={expanded ? `Hide deliveries for ${b.title}` : `Show deliveries for ${b.title}`}
                    className="p-1 rounded-xl hover:bg-[var(--bg-hover)] text-[var(--text-tertiary)]"
                  >
                    {expanded ? <ChevronUp className="w-4 h-4" aria-hidden="true" /> : <ChevronDown className="w-4 h-4" aria-hidden="true" />}
                  </button>
                </div>
                {expanded && (
                  <div className="border-t border-[var(--border-default)] px-4 py-2">
                    {!deliveries[b.id] ? (
                      <p className="text-xs text-[var(--text-tertiary)] py-2">Loading deliveries…</p>
                    ) : (deliveries[b.id] ?? []).length === 0 ? (
                      <p className="text-xs text-[var(--text-tertiary)] py-2">
                        No deliveries — this broadcast was never fanned out (banner only).
                      </p>
                    ) : (
                      <table className="w-full text-xs">
                        <thead>
                          <tr className="text-left text-[var(--text-tertiary)]">
                            <th className="py-1 pr-3 font-medium">Node</th>
                            <th className="py-1 pr-3 font-medium">Channel</th>
                            <th className="py-1 pr-3 font-medium">Status</th>
                            <th className="py-1 pr-3 font-medium">Attempts</th>
                            <th className="py-1 font-medium">Last error</th>
                          </tr>
                        </thead>
                        <tbody>
                          {(deliveries[b.id] ?? []).map((d) => (
                            <tr key={d.id} className="border-t border-[var(--border-default)]">
                              <td className="py-1 pr-3 text-[var(--text-primary)]">
                                {d.node_name ?? d.node_id}
                              </td>
                              <td className="py-1 pr-3 text-[var(--text-secondary)]">{d.channel_type}</td>
                              <td className="py-1 pr-3 font-medium" style={{ color: STATUS_STYLE[d.status] }}>
                                {d.status}
                              </td>
                              <td className="py-1 pr-3 text-[var(--text-secondary)]">{d.attempts}</td>
                              <td className="py-1 text-[var(--text-tertiary)] break-all">{d.last_error ?? '—'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </section>
      </div>

      {toast && <Toast message={toast.message} type={toast.type} onClose={clearToast} />}
    </DashboardLayout>
  );
}
