'use client';

import Link from 'next/link';
import {
  AlertTriangle,
  AlertCircle,
  CheckCircle,
  HelpCircle,
  RefreshCw,
  Stethoscope,
} from 'lucide-react';
import { DataState, LoadingState } from '@/components/ui';
import { deriveListDataState } from '@/lib/data-state';
import { ICON_EMPTY } from '@/lib/design-tokens';
import { SEVERITY_COLORS } from '../constants';
import type { ActiveAlert } from '../constants';

export function ActiveAlertsTab({
  activeAlerts,
  activeAlertCount,
  loading,
  activeAlertsError,
  onRefresh,
  onAcknowledge,
  onResolve,
  onDiagnose,
  onCreateRule,
}: {
  activeAlerts: ActiveAlert[];
  activeAlertCount: number;
  loading: boolean;
  activeAlertsError: string | null;
  onRefresh: () => void;
  onAcknowledge: (id: number) => void;
  onResolve: (id: number) => void;
  onDiagnose: (nodeId: string, nodeName: string, alertTitle: string) => void;
  onCreateRule: () => void;
}) {
  return (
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
          onClick={onRefresh}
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
                    onClick={() => onAcknowledge(alert.id)}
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
                    onClick={() => onResolve(alert.id)}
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
                    onClick={() => onDiagnose(alert.node_id!, alert.node_name || 'Node', alert.title)}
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
          onRetry={onRefresh}
          loading={<LoadingState variant="skeleton" rows={3} height={84} />}
          empty={{
            icon: <CheckCircle className={`${ICON_EMPTY} text-[var(--success)]`} />,
            title: 'All clear — no active alerts',
            description:
              'Your nodes are healthy. Alert evaluation runs every 5 minutes. Set up rules to get notified when something needs attention.',
            action: { label: 'Create an alert rule', onClick: onCreateRule },
          }}
        >
          <></>
        </DataState>
      </div>
    </div>
  );
}
